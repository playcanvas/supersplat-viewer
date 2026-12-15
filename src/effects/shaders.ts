// The gaussian modifier shaders (gaussian-modifiers-design.md §3 and §5), generated from the effect
// types a document uses: a copy-stage modifier that tags each gaussian as it arrives with its
// element and the effects whose volumes it may be in, a render-stage chunk that applies the
// element's opacity and the tagged effects every frame, and the same effects for the stochastic
// renderer's projector, which tests the volumes every frame instead of reading tags.
//
// The engine's renderer reads its data from RGBA32F textures, a texel a vec4, `TEXTURE_WIDTH`
// texels to a row, rather than uniform arrays, whose space WebGL2 guarantees little of: each
// element's two texels in one (`ELEMENT_TEXELS`), the effects' data in another. An element's first
// texel is its alpha scale, its effects as a bit mask, its transition's type (0 none, 1 dissolve,
// 2 reveal, 3 scatter) and the transition's progress (for a reveal, its front's distance); the
// second is the point a reveal grows from, and the transition's length (a dissolve's grain, a
// reveal's softness, a scatter's distance), in world units. The projector reads the same effect data from its uniform buffer. Each stage reads an
// effect vec4 by index through `effectVec`.
//
// Every effect's data is `EFFECT_VEC4S` vec4s, its volume's shapes among them:
//   0     amount (1 enabled, 0 off), falloff distance (world units), invert (0 or 1), the type's
//         index in the types in use
//   1, 2  the type's values (a hide's transition: kind, softness, scatter distance, grain, then a
//         cut's rim colour, brightened by its glow, and width in pixels; a move's node's turn from
//         rest, a quaternion, then its offset, in world space; a wind's, wind.ts)
//   3     how many shapes its volume has, whether it moves gaussians (1 or 0), a wind's time
//         (seconds), which is left out of what retags it, and whether it cuts (1 or 0)
//   4..   each shape, `SHAPE_VEC4S` apart: its world-to-node transform as rows, scaled by the node's
//         world scale so distances come out in world units; then the shape (0 box, 1 sphere,
//         2 capsule, 3 cylinder, 4 cone) and its size, scaled alike: half extents, or radius and
//         height
// The volume's distance is the least of its shapes', so it holds the points inside any of them.
import { MAX_VOLUME_SHAPES } from '../schemas/v3';

import type { EffectType } from './registry';

/** Effects with their own bit in a gaussian's tag; later ones are ignored. */
const MAX_EFFECTS = 16;

/** Texels to a row of the data textures. */
const TEXTURE_WIDTH = 256;

/** Elements with their own opacity and effect list; later ones are opaque and take every effect. */
const MAX_ELEMENTS = TEXTURE_WIDTH * 4;

/** Texels per element in the element texture. */
const ELEMENT_TEXELS = 2;

/** A splat transition's type, as an element's texel gives it; a fade is the alpha scale. */
const TRANSITION_CODES = { dissolve: 1, reveal: 2, scatter: 3 } as const;

const SHAPE_VEC4S = 4;

/** Where an effect's shapes start in its data. */
const SHAPES_AT = 4;

const EFFECT_VEC4S = SHAPES_AT + MAX_VOLUME_SHAPES * SHAPE_VEC4S;

const SHAPE_CODES: Record<string, number> = { box: 0, sphere: 1, capsule: 2, cylinder: 3, cone: 4 };

const DATA_SIZE = MAX_EFFECTS * EFFECT_VEC4S;

// Where gaussians overlap, coverage holds near solid until their alpha is small, so scaling alpha
// by a fraction isn't a fade by that fraction. This scale, for a fraction `t` shown, falls
// exponentially instead: fitted on the toy cat (2026-12-11), it gives coverage 0.9, 0.61, 0.23 and
// 0.09 at 0.75, 0.5, 0.25 and 0.1, and 0.04 just above 0, at 0 nothing. Splat opacity and effects
// fade by it alike
/**
 * The alpha scale that shows a fraction of a splat's coverage.
 *
 * @param t - The fraction, 0 to 1.
 * @returns The scale: 0 at 0, 1 at 1.
 */
const fadeScale = (t: number) => (t >= 1 ? 1 : t <= 0 ? 0 : Math.exp(-5 * (1 - t)));

// --- shared: the volume distance (the least of `shapeDistance`), weight and candidate test ---

const preludeGlsl = /* glsl */ `

// a shape's distance, its data at \`b\`
float shapeDistance(int b, vec3 world) {
    vec4 p = vec4(world, 1.0);
    vec3 q = vec3(dot(effectVec(b), p), dot(effectVec(b + 1), p), dot(effectVec(b + 2), p));
    vec4 shape = effectVec(b + 3);
    vec3 s = shape.yzw;
    if (shape.x < 0.5) {
        vec3 a = abs(q) - s;
        return length(max(a, 0.0)) + min(max(a.x, max(a.y, a.z)), 0.0);
    }
    if (shape.x < 1.5) return length(q) - s.x;
    if (shape.x < 2.5) {
        float mid = max(s.y * 0.5 - s.x, 0.0);
        return length(vec3(q.x, max(abs(q.y) - mid, 0.0), q.z)) - s.x;
    }
    if (shape.x < 3.5) {
        vec2 d = vec2(length(q.xz) - s.x, abs(q.y) - s.y * 0.5);
        return min(max(d.x, d.y), 0.0) + length(max(d, 0.0));
    }
    float h = s.y * 0.5;
    vec2 c = vec2(length(q.xz), q.y);
    vec2 ca = vec2(c.x - min(c.x, c.y < 0.0 ? s.x : 0.0), abs(c.y) - h);
    vec2 e = vec2(-s.x, 2.0 * h);
    vec2 cb = c - vec2(0.0, h) + e * clamp(dot(vec2(0.0, h) - c, e) / dot(e, e), 0.0, 1.0);
    float sgn = (cb.x < 0.0 && ca.y < 0.0) ? -1.0 : 1.0;
    return sgn * sqrt(min(dot(ca, ca), dot(cb, cb)));
}

// the effect's volume's distance, the least of its shapes'
float effectDistance(int k, vec3 world) {
    int b = k * ${EFFECT_VEC4S};
    int count = int(effectVec(b + 3).x + 0.5);
    float d = 3.0e38;
    for (int j = 0; j < ${MAX_VOLUME_SHAPES}; j++) {
        if (j >= count) break;
        d = min(d, shapeDistance(b + ${SHAPES_AT} + j * ${SHAPE_VEC4S}, world));
    }
    return d;
}

// 0 at the volume's surface and beyond, rising to 1 at the falloff distance inside it (1 throughout
// with no falloff), so the shape is where the effect ends; inverted if the effect is, by its amount
float effectWeight(int k, vec3 world) {
    vec4 params = effectVec(k * ${EFFECT_VEC4S});
    float d = effectDistance(k, world);
    float w = params.y > 0.0 ? clamp(-d / params.y, 0.0, 1.0) : (d <= 0.0 ? 1.0 : 0.0);
    if (params.z > 0.5) w = 1.0 - w;
    return w * params.x;
}

// whether the effect can reach the point when enabled: inside the volume, or inverted, outside its
// full-weight core, either widened by \`margin\` (a cut's band)
bool effectCandidate(int k, vec3 world, float margin) {
    vec4 params = effectVec(k * ${EFFECT_VEC4S});
    float d = effectDistance(k, world);
    return params.z > 0.5 ? d > -max(params.y, margin) : d <= margin;
}

// a cut: whether the effect cuts, and its distance, negative on the side it cuts away
bool effectCuts(int k) {
    return effectVec(k * ${EFFECT_VEC4S} + 3).w > 0.5;
}

float cutDistance(int k, vec3 world) {
    float d = effectDistance(k, world);
    return effectVec(k * ${EFFECT_VEC4S}).z > 0.5 ? -d : d;
}

// how far a gaussian reaches from its centre, world units, set as its scale is known
float splatReach = 0.0;

// a cut's share of a gaussian shown: one wholly on the side cut away fades by its strength; one
// crossing the surface is cut pixel by pixel, the fragment stage's
float hideCut(int k, vec3 p) {
    return cutDistance(k, p) < -splatReach ? 1.0 - effectVec(k * ${EFFECT_VEC4S}).x : 1.0;
}
// the effect's time, seconds
float effectTime(int k) {
    return effectVec(k * ${EFFECT_VEC4S} + 3).z;
}

// how high a point is in the effect's volume: 0 at the base of the shape nearest it, 1 at its top
float effectHeight(int k, vec3 world) {
    int b = k * ${EFFECT_VEC4S};
    int count = int(effectVec(b + 3).x + 0.5);
    float best = 3.0e38;
    float h = 1.0;
    for (int j = 0; j < ${MAX_VOLUME_SHAPES}; j++) {
        if (j >= count) break;
        int sb = b + ${SHAPES_AT} + j * ${SHAPE_VEC4S};
        float d = shapeDistance(sb, world);
        if (d < best) {
            best = d;
            float y = dot(effectVec(sb + 1), vec4(world, 1.0));
            vec4 shape = effectVec(sb + 3);
            float hh = shape.x < 0.5 ? shape.z : (shape.x < 1.5 ? shape.y : shape.z * 0.5);
            h = clamp((y + hh) / max(2.0 * hh, 1e-6), 0.0, 1.0);
        }
    }
    return h;
}

// quaternions (x, y, z, w): a after b, and v turned by q
vec4 effectQuatMul(vec4 a, vec4 b) {
    return vec4(a.w * b.xyz + b.w * a.xyz + cross(a.xyz, b.xyz), a.w * b.w - dot(a.xyz, b.xyz));
}

vec3 effectQuatRotate(vec4 q, vec3 v) {
    vec3 t = 2.0 * cross(q.xyz, v);
    return v + q.w * t + cross(q.xyz, t);
}
`;

const preludeWgsl = /* wgsl */ `

fn shapeDistance(b: u32, world: vec3f) -> f32 {
    let p = vec4f(world, 1.0);
    let q = vec3f(dot(effectVec(b), p), dot(effectVec(b + 1u), p), dot(effectVec(b + 2u), p));
    let shape = effectVec(b + 3u);
    let s = shape.yzw;
    if (shape.x < 0.5) {
        let a = abs(q) - s;
        return length(max(a, vec3f(0.0))) + min(max(a.x, max(a.y, a.z)), 0.0);
    }
    if (shape.x < 1.5) {
        return length(q) - s.x;
    }
    if (shape.x < 2.5) {
        let mid = max(s.y * 0.5 - s.x, 0.0);
        return length(vec3f(q.x, max(abs(q.y) - mid, 0.0), q.z)) - s.x;
    }
    if (shape.x < 3.5) {
        let d = vec2f(length(q.xz) - s.x, abs(q.y) - s.y * 0.5);
        return min(max(d.x, d.y), 0.0) + length(max(d, vec2f(0.0)));
    }
    let h = s.y * 0.5;
    let c = vec2f(length(q.xz), q.y);
    let ca = vec2f(c.x - min(c.x, select(0.0, s.x, c.y < 0.0)), abs(c.y) - h);
    let e = vec2f(-s.x, 2.0 * h);
    let cb = c - vec2f(0.0, h) + e * clamp(dot(vec2f(0.0, h) - c, e) / dot(e, e), 0.0, 1.0);
    let sgn = select(1.0, -1.0, cb.x < 0.0 && ca.y < 0.0);
    return sgn * sqrt(min(dot(ca, ca), dot(cb, cb)));
}

fn effectDistance(k: u32, world: vec3f) -> f32 {
    let b = k * ${EFFECT_VEC4S}u;
    let count = u32(effectVec(b + 3u).x + 0.5);
    var d = 3.0e38;
    for (var j = 0u; j < ${MAX_VOLUME_SHAPES}u; j++) {
        if (j >= count) {
            break;
        }
        d = min(d, shapeDistance(b + ${SHAPES_AT}u + j * ${SHAPE_VEC4S}u, world));
    }
    return d;
}

fn effectWeight(k: u32, world: vec3f) -> f32 {
    let params = effectVec(k * ${EFFECT_VEC4S}u);
    let d = effectDistance(k, world);
    var w = select(0.0, 1.0, d <= 0.0);
    if (params.y > 0.0) {
        w = clamp(-d / params.y, 0.0, 1.0);
    }
    if (params.z > 0.5) {
        w = 1.0 - w;
    }
    return w * params.x;
}

fn effectCandidate(k: u32, world: vec3f, margin: f32) -> bool {
    let params = effectVec(k * ${EFFECT_VEC4S}u);
    let d = effectDistance(k, world);
    return select(d <= margin, d > -max(params.y, margin), params.z > 0.5);
}

fn effectCuts(k: u32) -> bool {
    return effectVec(k * ${EFFECT_VEC4S}u + 3u).w > 0.5;
}

fn cutDistance(k: u32, world: vec3f) -> f32 {
    let d = effectDistance(k, world);
    return select(d, -d, effectVec(k * ${EFFECT_VEC4S}u).z > 0.5);
}

var<private> splatReach: f32 = 0.0;

fn hideCut(k: u32, p: vec3f) -> f32 {
    return select(1.0, 1.0 - effectVec(k * ${EFFECT_VEC4S}u).x, cutDistance(k, p) < -splatReach);
}
fn effectTime(k: u32) -> f32 {
    return effectVec(k * ${EFFECT_VEC4S}u + 3u).z;
}

fn effectHeight(k: u32, world: vec3f) -> f32 {
    let b = k * ${EFFECT_VEC4S}u;
    let count = u32(effectVec(b + 3u).x + 0.5);
    var best = 3.0e38;
    var h = 1.0;
    for (var j = 0u; j < ${MAX_VOLUME_SHAPES}u; j++) {
        if (j >= count) {
            break;
        }
        let sb = b + ${SHAPES_AT}u + j * ${SHAPE_VEC4S}u;
        let d = shapeDistance(sb, world);
        if (d < best) {
            best = d;
            let y = dot(effectVec(sb + 1u), vec4f(world, 1.0));
            let shape = effectVec(sb + 3u);
            var hh = shape.z * 0.5;
            if (shape.x < 0.5) {
                hh = shape.z;
            } else if (shape.x < 1.5) {
                hh = shape.y;
            }
            h = clamp((y + hh) / max(2.0 * hh, 1e-6), 0.0, 1.0);
        }
    }
    return h;
}

fn effectQuatMul(a: vec4f, b: vec4f) -> vec4f {
    return vec4f(a.w * b.xyz + b.w * a.xyz + cross(a.xyz, b.xyz), a.w * b.w - dot(a.xyz, b.xyz));
}

fn effectQuatRotate(q: vec4f, v: vec3f) -> vec3f {
    let t = 2.0 * cross(q.xyz, v);
    return v + q.w * t + cross(q.xyz, t);
}
`;

// --- splat transitions: how much of a gaussian its splat's transition shows, and where ---
//
// Each gaussian has a seed, from its centre in its file's space, so it keeps its random numbers as
// its node moves. `a` is an element's first texel, `b` its second (see above). A dissolve shows
// each gaussian when the progress passes its threshold, random or, with a grain, value noise over
// space; a reveal shows those inside its front; a scatter brings each in from an offset over the
// part of the progress its seed gives it, fading in as it comes.

const transitionGlsl = /* glsl */ `
float fadeScale(float t) {
    return t >= 1.0 ? 1.0 : (t <= 0.0 ? 0.0 : exp(-5.0 * (1.0 - t)));
}

uint transitionHash(uint x) {
    x ^= x >> 16u;
    x *= 0x7feb352du;
    x ^= x >> 15u;
    x *= 0x846ca68bu;
    x ^= x >> 16u;
    return x;
}

float transitionRand(uint x) {
    return float(transitionHash(x) >> 8u) / 16777216.0;
}

uint splatSeed(vec3 p) {
    return transitionHash(floatBitsToUint(p.x) ^ transitionHash(floatBitsToUint(p.y) ^ transitionHash(floatBitsToUint(p.z))));
}

float transitionLattice(vec3 c) {
    ivec3 q = ivec3(c);
    return transitionRand(uint(q.x) * 73856093u ^ uint(q.y) * 19349663u ^ uint(q.z) * 83492791u);
}

float transitionNoise(vec3 p) {
    vec3 i = floor(p);
    vec3 f = fract(p);
    f = f * f * (3.0 - 2.0 * f);
    float x00 = mix(transitionLattice(i), transitionLattice(i + vec3(1, 0, 0)), f.x);
    float x10 = mix(transitionLattice(i + vec3(0, 1, 0)), transitionLattice(i + vec3(1, 1, 0)), f.x);
    float x01 = mix(transitionLattice(i + vec3(0, 0, 1)), transitionLattice(i + vec3(1, 0, 1)), f.x);
    float x11 = mix(transitionLattice(i + vec3(0, 1, 1)), transitionLattice(i + vec3(1, 1, 1)), f.x);
    return mix(mix(x00, x10, f.y), mix(x01, x11, f.y), f.z);
}

float scatterProgress(float p, uint seed) {
    return clamp(p * 1.6 - transitionRand(seed) * 0.6, 0.0, 1.0);
}

vec3 scatterOffset(vec4 a, vec4 b, uint seed) {
    float k = 1.0 - scatterProgress(a.w, seed);
    vec3 dir = vec3(transitionRand(seed ^ 0x9e3779b9u), transitionRand(seed ^ 0x85ebca6bu), transitionRand(seed ^ 0xc2b2ae35u)) * 2.0 - 1.0;
    return normalize(dir + 1e-5) * b.w * k * k * (0.5 + transitionRand(seed ^ 0x27d4eb2fu));
}

float transitionAlpha(vec4 a, vec4 b, vec3 center, uint seed) {
    float h = transitionRand(seed);
    if (a.z < 1.5) {
        float g = b.w > 0.0 ? mix(transitionNoise(center / b.w), h, 0.2) : h;
        return clamp((a.w * 1.2 - g) / 0.2, 0.0, 1.0);
    }
    if (a.z < 2.5) {
        float d = distance(center, b.xyz) + (h - 0.5) * b.w * 0.5;
        return clamp((a.w - d) / b.w, 0.0, 1.0);
    }
    return scatterProgress(a.w, seed);
}

// A hide effect's share of a gaussian shown at its weight w, by its transition v0 (its kind: 0
// fade, 1 dissolve, 2 reveal, 3 scatter; the reveal edge's softness, a share of the falloff; the
// scatter distance and dissolve grain, in world units): the falloff plays the transition through
// space, from shown at the volume's surface to gone at the falloff's depth inside it
float hideShown(float w, vec4 v0, vec3 p, uint seed) {
    float s = 1.0 - w;
    if (v0.x < 0.5) return fadeScale(s);
    float h = transitionRand(seed);
    if (v0.x < 1.5) {
        float g = v0.w > 0.0 ? mix(transitionNoise(p / v0.w), h, 0.2) : h;
        float q = v0.w > 0.0 ? s : fadeScale(s);
        return clamp((q * 1.2 - g) / 0.2, 0.0, 1.0);
    }
    if (v0.x < 2.5) return clamp((s - 0.5 - (h - 0.5) * 0.5 * v0.y) / v0.y + 0.5, 0.0, 1.0);
    return scatterProgress(s, seed);
}

vec3 hideOffset(float w, vec4 v0, uint seed) {
    return abs(v0.x - 3.0) < 0.5 ? scatterOffset(vec4(0.0, 0.0, 0.0, 1.0 - w), vec4(0.0, 0.0, 0.0, v0.z), seed) : vec3(0.0);
}
`;

const transitionWgsl = /* wgsl */ `
fn fadeScale(t: f32) -> f32 {
    if (t >= 1.0) {
        return 1.0;
    }
    return select(exp(-5.0 * (1.0 - t)), 0.0, t <= 0.0);
}

fn transitionHash(x0: u32) -> u32 {
    var x = x0;
    x ^= x >> 16u;
    x *= 0x7feb352du;
    x ^= x >> 15u;
    x *= 0x846ca68bu;
    x ^= x >> 16u;
    return x;
}

fn transitionRand(x: u32) -> f32 {
    return f32(transitionHash(x) >> 8u) / 16777216.0;
}

fn splatSeed(p: vec3f) -> u32 {
    return transitionHash(bitcast<u32>(p.x) ^ transitionHash(bitcast<u32>(p.y) ^ transitionHash(bitcast<u32>(p.z))));
}

fn transitionLattice(c: vec3f) -> f32 {
    let q = vec3i(c);
    return transitionRand((bitcast<u32>(q.x) * 73856093u) ^ (bitcast<u32>(q.y) * 19349663u) ^ (bitcast<u32>(q.z) * 83492791u));
}

fn transitionNoise(p: vec3f) -> f32 {
    let i = floor(p);
    var f = fract(p);
    f = f * f * (3.0 - 2.0 * f);
    let x00 = mix(transitionLattice(i), transitionLattice(i + vec3f(1.0, 0.0, 0.0)), f.x);
    let x10 = mix(transitionLattice(i + vec3f(0.0, 1.0, 0.0)), transitionLattice(i + vec3f(1.0, 1.0, 0.0)), f.x);
    let x01 = mix(transitionLattice(i + vec3f(0.0, 0.0, 1.0)), transitionLattice(i + vec3f(1.0, 0.0, 1.0)), f.x);
    let x11 = mix(transitionLattice(i + vec3f(0.0, 1.0, 1.0)), transitionLattice(i + vec3f(1.0, 1.0, 1.0)), f.x);
    return mix(mix(x00, x10, f.y), mix(x01, x11, f.y), f.z);
}

fn scatterProgress(p: f32, seed: u32) -> f32 {
    return clamp(p * 1.6 - transitionRand(seed) * 0.6, 0.0, 1.0);
}

fn scatterOffset(a: vec4f, b: vec4f, seed: u32) -> vec3f {
    let k = 1.0 - scatterProgress(a.w, seed);
    let dir = vec3f(transitionRand(seed ^ 0x9e3779b9u), transitionRand(seed ^ 0x85ebca6bu), transitionRand(seed ^ 0xc2b2ae35u)) * 2.0 - 1.0;
    return normalize(dir + 1e-5) * b.w * k * k * (0.5 + transitionRand(seed ^ 0x27d4eb2fu));
}

fn transitionAlpha(a: vec4f, b: vec4f, center: vec3f, seed: u32) -> f32 {
    let h = transitionRand(seed);
    if (a.z < 1.5) {
        var g = h;
        if (b.w > 0.0) {
            g = mix(transitionNoise(center / b.w), h, 0.2);
        }
        return clamp((a.w * 1.2 - g) / 0.2, 0.0, 1.0);
    }
    if (a.z < 2.5) {
        let d = distance(center, b.xyz) + (h - 0.5) * b.w * 0.5;
        return clamp((a.w - d) / b.w, 0.0, 1.0);
    }
    return scatterProgress(a.w, seed);
}
fn hideShown(w: f32, v0: vec4f, p: vec3f, seed: u32) -> f32 {
    let s = 1.0 - w;
    if (v0.x < 0.5) {
        return fadeScale(s);
    }
    let h = transitionRand(seed);
    if (v0.x < 1.5) {
        var g = h;
        var q = fadeScale(s);
        if (v0.w > 0.0) {
            g = mix(transitionNoise(p / v0.w), h, 0.2);
            q = s;
        }
        return clamp((q * 1.2 - g) / 0.2, 0.0, 1.0);
    }
    if (v0.x < 2.5) {
        return clamp((s - 0.5 - (h - 0.5) * 0.5 * v0.y) / v0.y + 0.5, 0.0, 1.0);
    }
    return scatterProgress(s, seed);
}

fn hideOffset(w: f32, v0: vec4f, seed: u32) -> vec3f {
    if (abs(v0.x - 3.0) < 0.5) {
        return scatterOffset(vec4f(0.0, 0.0, 0.0, 1.0 - w), vec4f(0.0, 0.0, 0.0, v0.z), seed);
    }
    return vec3f(0.0);
}
`;

// --- the effects applied, per stage: each type's bodies, and a loop over the tagged effects ---
//
// Each stage weighs an effect at the gaussian's place `p`, where it was before anything moved it.
// The centre and rotation stages visit only the effects that move gaussians (their data's `moves`
// flag), so a document whose effects only fade pays nothing for them

// a stage's functions for each type, and the loop over the tagged effects calling them
const stageGlsl = (types: readonly EffectType[]) => {
    const fn = (t: EffectType, i: number, stage: 'opacity' | 'center' | 'rotation', head: string) =>
        t[stage] ? `${head.replace('#', `fx${i}_${stage}`)} {\n    ${t[stage].glsl}\n}\n` : '';
    const fns = types
        .map(
            (t, i) =>
                (t.code?.glsl ?? '') +
                fn(t, i, 'opacity', 'float #(float alpha, float w, vec4 v0, vec4 v1, vec3 p, uint seed, int k)') +
                fn(t, i, 'center', 'vec3 #(float w, vec4 v0, vec4 v1, vec3 p, uint seed, int k)') +
                fn(t, i, 'rotation', 'vec4 #(float w, vec4 v0, vec4 v1, vec3 p, uint seed, int k)')
        )
        .join('');
    const calls = (stage: 'opacity' | 'center' | 'rotation', call: (i: number) => string) =>
        types.map((t, i) => (t[stage] ? `        if (kind == ${i}) ${call(i)};\n` : '')).join('');
    const args = 'w, effectVec(b + 1), effectVec(b + 2), p, seed, k';
    return /* glsl */ `
${fns}
float applyEffectsOpacity(uint bits, vec3 p, float alpha, uint seed) {
    for (int k = 0; k < ${MAX_EFFECTS}; k++) {
        if (((bits >> uint(k)) & 1u) == 0u) continue;
        float w = effectWeight(k, p);
        if (w <= 0.0) continue;
        int b = k * ${EFFECT_VEC4S};
        int kind = int(effectVec(b).w + 0.5);
${calls('opacity', (i) => `alpha = fx${i}_opacity(alpha, ${args})`)}    }
    return alpha;
}

vec3 applyEffectsCenter(uint bits, vec3 p, uint seed) {
    vec3 offset = vec3(0.0);
    for (int k = 0; k < ${MAX_EFFECTS}; k++) {
        if (((bits >> uint(k)) & 1u) == 0u) continue;
        int b = k * ${EFFECT_VEC4S};
        if (effectVec(b + 3).y < 0.5) continue;
        float w = effectWeight(k, p);
        if (w <= 0.0) continue;
        int kind = int(effectVec(b).w + 0.5);
${calls('center', (i) => `offset += fx${i}_center(${args})`)}    }
    return offset;
}

vec4 applyEffectsRotation(uint bits, vec3 p, uint seed) {
    vec4 q = vec4(0.0, 0.0, 0.0, 1.0);
    for (int k = 0; k < ${MAX_EFFECTS}; k++) {
        if (((bits >> uint(k)) & 1u) == 0u) continue;
        int b = k * ${EFFECT_VEC4S};
        if (effectVec(b + 3).y < 0.5) continue;
        float w = effectWeight(k, p);
        if (w <= 0.0) continue;
        int kind = int(effectVec(b).w + 0.5);
${calls('rotation', (i) => `q = effectQuatMul(fx${i}_rotation(${args}), q)`)}    }
    return q;
}
`;
};

const stageWgsl = (types: readonly EffectType[]) => {
    const fn = (t: EffectType, i: number, stage: 'opacity' | 'center' | 'rotation', head: string) =>
        t[stage] ? `${head.replace('#', `fx${i}_${stage}`)} {\n    ${t[stage].wgsl}\n}\n` : '';
    const fns = types
        .map(
            (t, i) =>
                (t.code?.wgsl ?? '') +
                fn(t, i, 'opacity', 'fn #(alpha: f32, w: f32, v0: vec4f, v1: vec4f, p: vec3f, seed: u32, k: u32) -> f32') +
                fn(t, i, 'center', 'fn #(w: f32, v0: vec4f, v1: vec4f, p: vec3f, seed: u32, k: u32) -> vec3f') +
                fn(t, i, 'rotation', 'fn #(w: f32, v0: vec4f, v1: vec4f, p: vec3f, seed: u32, k: u32) -> vec4f')
        )
        .join('');
    const calls = (stage: 'opacity' | 'center' | 'rotation', call: (i: number) => string) =>
        types.map((t, i) => (t[stage] ? `        if (kind == ${i}u) { ${call(i)}; }\n` : '')).join('');
    const args = 'w, effectVec(b + 1u), effectVec(b + 2u), p, seed, k';
    return /* wgsl */ `
${fns}
fn applyEffectsOpacity(bits: u32, p: vec3f, alpha: f32, seed: u32) -> f32 {
    var a = alpha;
    for (var k = 0u; k < ${MAX_EFFECTS}u; k++) {
        if (((bits >> k) & 1u) == 0u) {
            continue;
        }
        let w = effectWeight(k, p);
        if (w <= 0.0) {
            continue;
        }
        let b = k * ${EFFECT_VEC4S}u;
        let kind = u32(effectVec(b).w + 0.5);
${calls('opacity', (i) => `a = fx${i}_opacity(a, ${args})`)}    }
    return a;
}

fn applyEffectsCenter(bits: u32, p: vec3f, seed: u32) -> vec3f {
    var offset = vec3f(0.0);
    for (var k = 0u; k < ${MAX_EFFECTS}u; k++) {
        if (((bits >> k) & 1u) == 0u) {
            continue;
        }
        let b = k * ${EFFECT_VEC4S}u;
        if (effectVec(b + 3u).y < 0.5) {
            continue;
        }
        let w = effectWeight(k, p);
        if (w <= 0.0) {
            continue;
        }
        let kind = u32(effectVec(b).w + 0.5);
${calls('center', (i) => `offset = offset + fx${i}_center(${args})`)}    }
    return offset;
}

fn applyEffectsRotation(bits: u32, p: vec3f, seed: u32) -> vec4f {
    var q = vec4f(0.0, 0.0, 0.0, 1.0);
    for (var k = 0u; k < ${MAX_EFFECTS}u; k++) {
        if (((bits >> k) & 1u) == 0u) {
            continue;
        }
        let b = k * ${EFFECT_VEC4S}u;
        if (effectVec(b + 3u).y < 0.5) {
            continue;
        }
        let w = effectWeight(k, p);
        if (w <= 0.0) {
            continue;
        }
        let kind = u32(effectVec(b).w + 0.5);
${calls('rotation', (i) => `q = effectQuatMul(fx${i}_rotation(${args}), q)`)}    }
    return q;
}
`;
};

// --- the engine's renderer: the copy-stage modifier per splat, the render-stage chunk ---

const EMPTY_ROTATION_GLSL = /* glsl */ `
void modifySplatRotationScale(vec3 originalCenter, vec3 modifiedCenter, inout vec4 rotation, inout vec3 scale) {}
`;

const EMPTY_ROTATION_WGSL = /* wgsl */ `
fn modifySplatRotationScale(originalCenter: vec3f, modifiedCenter: vec3f, rotation: ptr<function, vec4f>, scale: ptr<function, vec3f>) {}
`;

const EMPTY_GLSL = /* glsl */ `
void modifySplatCenter(inout vec3 center) {}
${EMPTY_ROTATION_GLSL}`;

const EMPTY_WGSL = /* wgsl */ `
fn modifySplatCenter(center: ptr<function, vec3f>) {}
${EMPTY_ROTATION_WGSL}`;

// An element's texel `k` (0 or 1) in the element texture
const elementTexGlsl = /* glsl */ `
uniform highp sampler2D uSplatTex;
vec4 elementVec(uint element, uint k) {
    uint i = element * ${ELEMENT_TEXELS}u + k;
    return texelFetch(uSplatTex, ivec2(int(i % ${TEXTURE_WIDTH}u), int(i / ${TEXTURE_WIDTH}u)), 0);
}
`;

const elementTexWgsl = /* wgsl */ `
var uSplatTex: texture_2d<f32>;
fn elementVec(element: u32, k: u32) -> vec4f {
    let i = element * ${ELEMENT_TEXELS}u + k;
    return textureLoad(uSplatTex, vec2i(i32(i % ${TEXTURE_WIDTH}u), i32(i / ${TEXTURE_WIDTH}u)), 0);
}
`;

const effectTexGlsl = /* glsl */ `
uniform highp sampler2D uEffectTex;
vec4 effectVec(int i) {
    uint u = uint(i);
    return texelFetch(uEffectTex, ivec2(int(u % ${TEXTURE_WIDTH}u), int(u / ${TEXTURE_WIDTH}u)), 0);
}
`;

const effectTexWgsl = /* wgsl */ `
var uEffectTex: texture_2d<f32>;
fn effectVec(i: u32) -> vec4f {
    return textureLoad(uEffectTex, vec2i(i32(i % ${TEXTURE_WIDTH}u), i32(i / ${TEXTURE_WIDTH}u)), 0);
}
`;

// Tags each gaussian as it's copied, in its two words: its element (the low 16 bits) and a bit per
// effect it may be in (the high 16), then its seed for transitions. Takes the splat's element
// (`uSplatElement`), the effects that act on it (`uEffectCandidates`, a bit mask) and the effect
// data as of the last tagging (`uEffectTex`)
const copyGlsl = /* glsl */ `
uniform float uSplatElement;
uniform float uEffectCandidates;
${effectTexGlsl}
${preludeGlsl}
${transitionGlsl}
${EMPTY_GLSL}
void modifySplatColor(vec3 center, inout vec4 color) {
    uint candidates = uint(uEffectCandidates);
    uint flags = 0u;
    if (candidates != 0u) {
        for (int k = 0; k < ${MAX_EFFECTS}; k++) {
            if (((candidates >> uint(k)) & 1u) != 0u && effectCandidate(k, center, 0.0)) flags |= 1u << uint(k);
        }
    }
    writeSplatTag(uvec4(min(uint(uSplatElement), 65535u) | (flags << 16u), splatSeed(getCenter()), 0u, 0u));
}
`;

const copyWgsl = /* wgsl */ `
uniform uSplatElement: f32;
uniform uEffectCandidates: f32;
${effectTexWgsl}
${preludeWgsl}
${transitionWgsl}
${EMPTY_WGSL}
fn modifySplatColor(center: vec3f, color: ptr<function, vec4f>) {
    let candidates = u32(uniform.uEffectCandidates);
    var flags = 0u;
    if (candidates != 0u) {
        for (var k = 0u; k < ${MAX_EFFECTS}u; k++) {
            if (((candidates >> k) & 1u) != 0u && effectCandidate(k, center, 0.0)) {
                flags = flags | (1u << k);
            }
        }
    }
    writeSplatTag(vec4u(min(u32(uniform.uSplatElement), 65535u) | (flags << 16u), splatSeed(getCenter()), 0u, 0u));
}
`;

// Every frame, on what's drawn: a scattering element's gaussians moved, the element's opacity and
// transition, then the effects tagged, except that an effect being moved or reshaped
// (`uEffectLive`) is tested here instead, its tags being stale until it rests and is tagged again.
// `uSplatTex` holds each element's texels, `uEffectTex` the effect data now; `uEffectActive` is the
// effects enabled.
//
// With `cut`, the cuts (`uEffectCut`) are always tested here, within a band of their surface (the
// gaussian's reach and the rim's width at its distance: `uCutEye` is the camera's place, `uCutPixel`
// a pixel's width at a distance of 1), and each gaussian in a band is flagged in `cutBits` for the
// fragment stage (`cutPsGlsl`) to cut pixel by pixel
const renderGlsl = (types: readonly EffectType[], cut: boolean) => /* glsl */ `
uniform float uEffectActive;
uniform float uEffectLive;
${
    cut
        ? `uniform float uEffectCut;
uniform vec3 uCutEye;
uniform float uCutPixel;
`
        : ''
}${elementTexGlsl}
${effectTexGlsl}
${preludeGlsl}
${transitionGlsl}
${stageGlsl(types)}
// where the gaussian was before anything moved it: every weight is taken there
vec3 splatPlace = vec3(0.0);
bool splatPlaced = false;

${
    cut
        ? `// a cut's band about its surface: the gaussian's reach, and the rim's width at its distance
float cutBand(int k, vec3 p) {
    return splatReach + effectVec(k * ${EFFECT_VEC4S} + 2).w * uCutPixel * distance(uCutEye, p);
}
`
        : ''
}
// the effects that may act on a gaussian: those of its element, as tagged, but those being moved
// or reshaped${cut ? ', and cuts,' : ''} tested here
uint effectBits(uvec4 tag, uint element, vec3 p) {
    uint candidates = element < ${MAX_ELEMENTS}u ? uint(elementVec(element, 0u).y) : ${(1 << MAX_EFFECTS) - 1}u;
    uint live = ${cut ? '(uint(uEffectLive) | uint(uEffectCut))' : 'uint(uEffectLive)'} & candidates;
    uint bits = (tag.x >> 16u) & ~live;
    if (live != 0u) {
        for (int k = 0; k < ${MAX_EFFECTS}; k++) {
            if (((live >> uint(k)) & 1u) != 0u && effectCandidate(k, p, ${cut ? 'effectCuts(k) ? cutBand(k, p) : 0.0' : '0.0'})) bits |= 1u << uint(k);
        }
    }
    return bits & uint(uEffectActive);
}

void modifySplatRotationScale(vec3 originalCenter, vec3 modifiedCenter, inout vec4 rotation, inout vec3 scale) {
    splatReach = 3.0 * max(scale.x, max(scale.y, scale.z));
    vec3 p = splatPlaced ? splatPlace : originalCenter;
    uvec4 tag = loadSplatTag();
    uint bits = effectBits(tag, tag.x & 0xffffu, p);
    if (bits != 0u) rotation = effectQuatMul(applyEffectsRotation(bits, p, tag.y), rotation);
}

void modifySplatCenter(inout vec3 center) {
    splatPlace = center;
    splatPlaced = true;
    uvec4 tag = loadSplatTag();
    uint element = tag.x & 0xffffu;
    if (element < ${MAX_ELEMENTS}u) {
        vec4 a = elementVec(element, 0u);
        if (a.z > 2.5) center += scatterOffset(a, elementVec(element, 1u), tag.y);
    }
    uint bits = effectBits(tag, element, splatPlace);
    if (bits != 0u) center += applyEffectsCenter(bits, splatPlace, tag.y);
}
void modifySplatColor(vec3 center, inout vec4 color) {
    vec3 p = splatPlaced ? splatPlace : center;
    uvec4 tag = loadSplatTag();
    uint element = tag.x & 0xffffu;
    if (element < ${MAX_ELEMENTS}u) {
        vec4 e = elementVec(element, 0u);
        color.a *= e.x;
        if (e.z > 0.5) color.a *= transitionAlpha(e, elementVec(element, 1u), p, tag.y);
    }
    uint bits = effectBits(tag, element, p);
    if (bits != 0u) color.a = applyEffectsOpacity(bits, p, color.a, tag.y);${
        cut
            ? `
    // the cuts whose surface the gaussian is near, for the fragment stage
    uint cuts = bits & uint(uEffectCut);
    uint flags = 0u;
    for (int k = 0; k < ${MAX_EFFECTS}; k++) {
        if (((cuts >> uint(k)) & 1u) != 0u && abs(cutDistance(k, p)) < cutBand(k, p)) flags |= 1u << uint(k);
    }
    setCutBits(flags);`
            : ''
    }
}
`;

const renderWgsl = (types: readonly EffectType[], cut: boolean) => /* wgsl */ `
uniform uEffectActive: f32;
uniform uEffectLive: f32;
${
    cut
        ? `uniform uEffectCut: f32;
uniform uCutEye: vec3f;
uniform uCutPixel: f32;
`
        : ''
}${elementTexWgsl}
${effectTexWgsl}
${preludeWgsl}
${transitionWgsl}
${stageWgsl(types)}
var<private> splatPlace: vec3f;
var<private> splatPlaced: bool;

${
    cut
        ? `fn cutBand(k: u32, p: vec3f) -> f32 {
    return splatReach + effectVec(k * ${EFFECT_VEC4S}u + 2u).w * uniform.uCutPixel * distance(uniform.uCutEye, p);
}
`
        : ''
}
fn effectBits(tag: vec4u, element: u32, p: vec3f) -> u32 {
    var candidates = ${(1 << MAX_EFFECTS) - 1}u;
    if (element < ${MAX_ELEMENTS}u) {
        candidates = u32(elementVec(element, 0u).y);
    }
    let live = ${cut ? '(u32(uniform.uEffectLive) | u32(uniform.uEffectCut))' : 'u32(uniform.uEffectLive)'} & candidates;
    var bits = (tag.x >> 16u) & ~live;
    if (live != 0u) {
        for (var k = 0u; k < ${MAX_EFFECTS}u; k++) {
            if (((live >> k) & 1u) != 0u && effectCandidate(k, p, ${cut ? 'select(0.0, cutBand(k, p), effectCuts(k))' : '0.0'})) {
                bits = bits | (1u << k);
            }
        }
    }
    return bits & u32(uniform.uEffectActive);
}

fn modifySplatRotationScale(originalCenter: vec3f, modifiedCenter: vec3f, rotation: ptr<function, vec4f>, scale: ptr<function, vec3f>) {
    splatReach = 3.0 * max((*scale).x, max((*scale).y, (*scale).z));
    var p = originalCenter;
    if (splatPlaced) {
        p = splatPlace;
    }
    let tag = loadSplatTag();
    let bits = effectBits(tag, tag.x & 0xffffu, p);
    if (bits != 0u) {
        *rotation = effectQuatMul(applyEffectsRotation(bits, p, tag.y), *rotation);
    }
}

fn modifySplatCenter(center: ptr<function, vec3f>) {
    splatPlace = *center;
    splatPlaced = true;
    let tag = loadSplatTag();
    let element = tag.x & 0xffffu;
    if (element < ${MAX_ELEMENTS}u) {
        let a = elementVec(element, 0u);
        if (a.z > 2.5) {
            *center = *center + scatterOffset(a, elementVec(element, 1u), tag.y);
        }
    }
    let bits = effectBits(tag, element, splatPlace);
    if (bits != 0u) {
        *center = *center + applyEffectsCenter(bits, splatPlace, tag.y);
    }
}
fn modifySplatColor(center: vec3f, color: ptr<function, vec4f>) {
    var p = center;
    if (splatPlaced) {
        p = splatPlace;
    }
    let tag = loadSplatTag();
    let element = tag.x & 0xffffu;
    var alpha = (*color).a;
    if (element < ${MAX_ELEMENTS}u) {
        let e = elementVec(element, 0u);
        alpha = alpha * e.x;
        if (e.z > 0.5) {
            alpha = alpha * transitionAlpha(e, elementVec(element, 1u), p, tag.y);
        }
    }
    let bits = effectBits(tag, element, p);
    if (bits != 0u) {
        alpha = applyEffectsOpacity(bits, p, alpha, tag.y);
    }
    (*color).a = alpha;${
        cut
            ? `
    let cuts = bits & u32(uniform.uEffectCut);
    var flags = 0u;
    for (var k = 0u; k < ${MAX_EFFECTS}u; k++) {
        if (((cuts >> k) & 1u) != 0u && abs(cutDistance(k, p)) < cutBand(k, p)) {
            flags = flags | (1u << k);
        }
    }
    setCutBits(flags);`
            : ''
    }
}
`;

// The engine's fragment stage for cuts: for a gaussian flagged near a cut's surface (`cutBits`), each
// pixel rebuilds its place in the world from its depth (`uCutViewProjectionInverse`, the device's:
// on WebGPU, clip depth 0 to 1; `uCutScreen` the target's size and its inverse), is cut away on
// the cut's side by the cut's strength, and glows within the rim's width outside it, gated by the
// pixel's own opacity so faint pixels don't glow
const cutPsGlsl = /* glsl */ `
uniform vec3 uCutEye;
uniform float uCutPixel;
uniform mat4 uCutViewProjectionInverse;
uniform vec4 uCutScreen;
${effectTexGlsl}
${preludeGlsl}
vec3 cutWorld() {
    vec2 ndc = gl_FragCoord.xy * uCutScreen.zw * 2.0 - 1.0;
    vec4 world = uCutViewProjectionInverse * vec4(ndc, gl_FragCoord.z * 2.0 - 1.0, 1.0);
    return world.xyz / world.w;
}

void modifySplatColor(vec2 gaussianUV, inout vec4 color) {
    uint flags = getCutBits();
    if (flags == 0u) return;
    vec3 p = cutWorld();
    float pixel = distance(uCutEye, p) * uCutPixel;
    float fade = 0.0;
    float rim = 0.0;
    vec3 rimColor = vec3(0.0);
    for (int k = 0; k < ${MAX_EFFECTS}; k++) {
        if (((flags >> uint(k)) & 1u) == 0u) continue;
        float s = effectVec(k * ${EFFECT_VEC4S}).x;
        float d = cutDistance(k, p);
        if (d < 0.0) {
            fade = max(fade, s);
            continue;
        }
        vec4 edge = effectVec(k * ${EFFECT_VEC4S} + 2);
        float r = edge.w > 0.0 ? (1.0 - smoothstep(0.0, edge.w * pixel, d)) * s : 0.0;
        if (r > rim) {
            rim = r;
            rimColor = edge.rgb;
        }
    }
    color.a *= 1.0 - fade;
    color.rgb = mix(color.rgb, rimColor, rim * color.a);
}
`;

const cutPsWgsl = /* wgsl */ `
uniform uCutEye: vec3f;
uniform uCutPixel: f32;
uniform uCutViewProjectionInverse: mat4x4f;
uniform uCutScreen: vec4f;
${effectTexWgsl}
${preludeWgsl}
fn cutWorld() -> vec3f {
    let uv = pcPosition.xy * uniform.uCutScreen.zw;
    let ndc = vec3f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, pcPosition.z);
    let world = uniform.uCutViewProjectionInverse * vec4f(ndc, 1.0);
    return world.xyz / world.w;
}

fn modifySplatColor(gaussianUV: vec2f, color: ptr<function, vec4f>) {
    let flags = getCutBits();
    if (flags == 0u) {
        return;
    }
    let p = cutWorld();
    let pixel = distance(uniform.uCutEye, p) * uniform.uCutPixel;
    var fade = 0.0;
    var rim = 0.0;
    var rimColor = vec3f(0.0);
    for (var k = 0u; k < ${MAX_EFFECTS}u; k++) {
        if (((flags >> k) & 1u) == 0u) {
            continue;
        }
        let s = effectVec(k * ${EFFECT_VEC4S}u).x;
        let d = cutDistance(k, p);
        if (d < 0.0) {
            fade = max(fade, s);
            continue;
        }
        let edge = effectVec(k * ${EFFECT_VEC4S}u + 2u);
        var r = 0.0;
        if (edge.w > 0.0) {
            r = (1.0 - smoothstep(0.0, edge.w * pixel, d)) * s;
        }
        if (r > rim) {
            rim = r;
            rimColor = edge.rgb;
        }
    }
    (*color).a = (*color).a * (1.0 - fade);
    (*color) = vec4f(mix((*color).rgb, rimColor, rim * (*color).a), (*color).a);
}
`;

// --- the stochastic renderer's projector: the effects per file, tested every frame ---

/**
 * The projector's effect code for the types in use: `applyEffectsOpacity(bits, place, alpha, seed)`
 * and `applyEffectsCenter(bits, place, seed)`, reading `uniforms.effectData`.
 *
 * @param types - The types in use, in the order their indices in the data name them.
 * @returns The WGSL.
 */
const directWgsl = (types: readonly EffectType[]) => /* wgsl */ `
fn effectVec(i: u32) -> vec4f {
    return uniforms.effectData[i];
}
${preludeWgsl}${stageWgsl(types)}`;

export {
    DATA_SIZE,
    EFFECT_VEC4S,
    ELEMENT_TEXELS,
    TRANSITION_CODES,
    MAX_EFFECTS,
    MAX_ELEMENTS,
    SHAPE_CODES,
    SHAPE_VEC4S,
    SHAPES_AT,
    TEXTURE_WIDTH,
    fadeScale,
    copyGlsl,
    copyWgsl,
    cutPsGlsl,
    cutPsWgsl,
    directWgsl,
    renderGlsl,
    renderWgsl,
    transitionWgsl
};
