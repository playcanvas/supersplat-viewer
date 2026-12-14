// The gaussian modifier shaders (gaussian-modifiers-design.md §3 and §5), generated from the effect
// types a document uses: a copy-stage modifier that tags each gaussian as it arrives with its
// element and the effects whose volumes it may be in, a render-stage chunk that applies the
// element's opacity and the tagged effects every frame, and the same effects for the stochastic
// renderer's projector, which tests the volumes every frame instead of reading tags.
//
// The engine's renderer reads its data from RGBA32F textures, a texel a vec4, `TEXTURE_WIDTH`
// texels to a row, rather than uniform arrays, whose space WebGL2 guarantees little of: each
// element's texel in one (its alpha scale, then its effects as a bit mask), the effects' data in
// another. The projector reads the same effect data from its uniform buffer. Each stage reads an
// effect vec4 by index through `effectVec`.
//
// Every effect's data is `EFFECT_VEC4S` vec4s, its volume's shapes among them:
//   0     amount (1 enabled, 0 off), falloff distance (world units), invert (0 or 1), the type's
//         index in the types in use
//   1, 2  the type's values
//   3     how many shapes its volume has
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
float fadeScale(float t) {
    return t >= 1.0 ? 1.0 : (t <= 0.0 ? 0.0 : exp(-5.0 * (1.0 - t)));
}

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

// 1 inside, falling to 0 at the falloff distance beyond, inverted if the effect is, by its amount
float effectWeight(int k, vec3 world) {
    vec4 params = effectVec(k * ${EFFECT_VEC4S});
    float d = effectDistance(k, world);
    float w = d <= 0.0 ? 1.0 : (params.y > 0.0 ? clamp(1.0 - d / params.y, 0.0, 1.0) : 0.0);
    if (params.z > 0.5) w = 1.0 - w;
    return w * params.x;
}

// whether the effect can reach the point when enabled
bool effectCandidate(int k, vec3 world) {
    vec4 params = effectVec(k * ${EFFECT_VEC4S});
    float d = effectDistance(k, world);
    return params.z > 0.5 ? d > 0.0 : d <= params.y;
}
`;

const preludeWgsl = /* wgsl */ `
fn fadeScale(t: f32) -> f32 {
    if (t >= 1.0) {
        return 1.0;
    }
    return select(exp(-5.0 * (1.0 - t)), 0.0, t <= 0.0);
}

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
    var w = 0.0;
    if (d <= 0.0) {
        w = 1.0;
    } else if (params.y > 0.0) {
        w = clamp(1.0 - d / params.y, 0.0, 1.0);
    }
    if (params.z > 0.5) {
        w = 1.0 - w;
    }
    return w * params.x;
}

fn effectCandidate(k: u32, world: vec3f) -> bool {
    let params = effectVec(k * ${EFFECT_VEC4S}u);
    let d = effectDistance(k, world);
    return select(d <= params.y, d > 0.0, params.z > 0.5);
}
`;

// --- the effects applied, per stage: each type's bodies, and a loop over the tagged effects ---

const opacityGlsl = (types: readonly EffectType[]) => {
    const fns = types
        .map((t, i) =>
            t.opacity
                ? `float fx${i}_opacity(float alpha, float w, vec4 v0, vec4 v1) {\n    ${t.opacity.glsl}\n}\n`
                : ''
        )
        .join('');
    const calls = types
        .map((t, i) =>
            t.opacity
                ? `        if (kind == ${i}) alpha = fx${i}_opacity(alpha, w, effectVec(b + 1), effectVec(b + 2));\n`
                : ''
        )
        .join('');
    return /* glsl */ `
${fns}
float applyEffectsOpacity(uint bits, vec3 p, float alpha) {
    for (int k = 0; k < ${MAX_EFFECTS}; k++) {
        if (((bits >> uint(k)) & 1u) == 0u) continue;
        float w = effectWeight(k, p);
        if (w <= 0.0) continue;
        int b = k * ${EFFECT_VEC4S};
        int kind = int(effectVec(b).w + 0.5);
${calls}    }
    return alpha;
}
`;
};

const opacityWgsl = (types: readonly EffectType[]) => {
    const fns = types
        .map((t, i) =>
            t.opacity
                ? `fn fx${i}_opacity(alpha: f32, w: f32, v0: vec4f, v1: vec4f) -> f32 {\n    ${t.opacity.wgsl}\n}\n`
                : ''
        )
        .join('');
    const calls = types
        .map((t, i) =>
            t.opacity
                ? `        if (kind == ${i}u) { a = fx${i}_opacity(a, w, effectVec(b + 1u), effectVec(b + 2u)); }\n`
                : ''
        )
        .join('');
    return /* wgsl */ `
${fns}
fn applyEffectsOpacity(bits: u32, p: vec3f, alpha: f32) -> f32 {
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
${calls}    }
    return a;
}
`;
};

// --- the engine's renderer: the copy-stage modifier per splat, the render-stage chunk ---

const EMPTY_GLSL = /* glsl */ `
void modifySplatCenter(inout vec3 center) {}
void modifySplatRotationScale(vec3 originalCenter, vec3 modifiedCenter, inout vec4 rotation, inout vec3 scale) {}
`;

const EMPTY_WGSL = /* wgsl */ `
fn modifySplatCenter(center: ptr<function, vec3f>) {}
fn modifySplatRotationScale(originalCenter: vec3f, modifiedCenter: vec3f, rotation: ptr<function, vec4f>, scale: ptr<function, vec3f>) {}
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

// Tags each gaussian as it's copied: its element, and a bit per effect it may be in. Takes the
// splat's element (`uSplatElement`), the effects that act on it (`uEffectCandidates`, a bit mask)
// and the effect data as of the last tagging (`uEffectTex`)
const copyGlsl = /* glsl */ `
uniform float uSplatElement;
uniform float uEffectCandidates;
${effectTexGlsl}
${preludeGlsl}
${EMPTY_GLSL}
void modifySplatColor(vec3 center, inout vec4 color) {
    uint candidates = uint(uEffectCandidates);
    uint flags = 0u;
    if (candidates != 0u) {
        for (int k = 0; k < ${MAX_EFFECTS}; k++) {
            if (((candidates >> uint(k)) & 1u) != 0u && effectCandidate(k, center)) flags |= 1u << uint(k);
        }
    }
    writeSplatTag(uvec4(uint(uSplatElement), flags, 0u, 0u));
}
`;

const copyWgsl = /* wgsl */ `
uniform uSplatElement: f32;
uniform uEffectCandidates: f32;
${effectTexWgsl}
${preludeWgsl}
${EMPTY_WGSL}
fn modifySplatColor(center: vec3f, color: ptr<function, vec4f>) {
    let candidates = u32(uniform.uEffectCandidates);
    var flags = 0u;
    if (candidates != 0u) {
        for (var k = 0u; k < ${MAX_EFFECTS}u; k++) {
            if (((candidates >> k) & 1u) != 0u && effectCandidate(k, center)) {
                flags = flags | (1u << k);
            }
        }
    }
    writeSplatTag(vec4u(u32(uniform.uSplatElement), flags, 0u, 0u));
}
`;

// Every frame, on what's drawn: the element's opacity, then the effects tagged, except that an
// effect being moved or reshaped (`uEffectLive`) is tested here instead, its tags being stale until
// it rests and is tagged again. `uSplatTex` holds each element's texel (its alpha scale and its
// effects), `uEffectTex` the effect data now; `uEffectActive` is the effects enabled
const renderGlsl = (types: readonly EffectType[]) => /* glsl */ `
uniform highp sampler2D uSplatTex;
uniform float uEffectActive;
uniform float uEffectLive;
${effectTexGlsl}
${preludeGlsl}
${opacityGlsl(types)}
${EMPTY_GLSL}
void modifySplatColor(vec3 center, inout vec4 color) {
    uvec4 tag = loadSplatTag();
    uint element = tag.x;
    uint candidates = ${(1 << MAX_EFFECTS) - 1}u;
    if (element < ${MAX_ELEMENTS}u) {
        vec4 e = texelFetch(uSplatTex, ivec2(int(element % ${TEXTURE_WIDTH}u), int(element / ${TEXTURE_WIDTH}u)), 0);
        color.a *= e.x;
        candidates = uint(e.y);
    }
    uint live = uint(uEffectLive) & candidates;
    uint bits = tag.y & ~live;
    if (live != 0u) {
        for (int k = 0; k < ${MAX_EFFECTS}; k++) {
            if (((live >> uint(k)) & 1u) != 0u && effectCandidate(k, center)) bits |= 1u << uint(k);
        }
    }
    bits &= uint(uEffectActive);
    if (bits != 0u) color.a = applyEffectsOpacity(bits, center, color.a);
}
`;

const renderWgsl = (types: readonly EffectType[]) => /* wgsl */ `
var uSplatTex: texture_2d<f32>;
uniform uEffectActive: f32;
uniform uEffectLive: f32;
${effectTexWgsl}
${preludeWgsl}
${opacityWgsl(types)}
${EMPTY_WGSL}
fn modifySplatColor(center: vec3f, color: ptr<function, vec4f>) {
    let tag = loadSplatTag();
    let element = tag.x;
    var candidates = ${(1 << MAX_EFFECTS) - 1}u;
    var alpha = (*color).a;
    if (element < ${MAX_ELEMENTS}u) {
        let e = textureLoad(uSplatTex, vec2i(i32(element % ${TEXTURE_WIDTH}u), i32(element / ${TEXTURE_WIDTH}u)), 0);
        alpha = alpha * e.x;
        candidates = u32(e.y);
    }
    let live = u32(uniform.uEffectLive) & candidates;
    var bits = tag.y & ~live;
    if (live != 0u) {
        for (var k = 0u; k < ${MAX_EFFECTS}u; k++) {
            if (((live >> k) & 1u) != 0u && effectCandidate(k, center)) {
                bits = bits | (1u << k);
            }
        }
    }
    bits = bits & u32(uniform.uEffectActive);
    if (bits != 0u) {
        alpha = applyEffectsOpacity(bits, center, alpha);
    }
    (*color).a = alpha;
}
`;

// --- the stochastic renderer's projector: the effects per file, tested every frame ---

/**
 * The projector's effect code for the types in use: `applyEffectsOpacity(bits, center, alpha)`,
 * reading `uniforms.effectData`.
 *
 * @param types - The types in use, in the order their indices in the data name them.
 * @returns The WGSL.
 */
const directWgsl = (types: readonly EffectType[]) => /* wgsl */ `
fn effectVec(i: u32) -> vec4f {
    return uniforms.effectData[i];
}
${preludeWgsl}${opacityWgsl(types)}`;

export {
    DATA_SIZE,
    EFFECT_VEC4S,
    MAX_EFFECTS,
    MAX_ELEMENTS,
    SHAPE_CODES,
    SHAPE_VEC4S,
    SHAPES_AT,
    TEXTURE_WIDTH,
    fadeScale,
    copyGlsl,
    copyWgsl,
    directWgsl,
    renderGlsl,
    renderWgsl
};
