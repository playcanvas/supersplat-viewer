import type { EffectType } from './registry';

// The wind (ported from the SuperSplat editor's prototype deformer): two motions from each
// gaussian's place alone, so they cost no per-gaussian data. The wind sways the gaussians
// downwind, more toward the top of the volume, its gusts travelling downwind; and leaves: the
// world is cut into cells of the leaf size, and the gaussians of a cell rock together as one rigid
// leaf about a pivot near it, on an axis, at a rate and phase of its own (hashed from the cell),
// turning the gaussians too, which is most of what reads as foliage. Both are weighted by the
// effect's weight, so they fade out over the volume's falloff.
//
// Its data: v0 is the heading (x and z of a unit vector), the sway distance at the volume's top
// (world units) and sways per second; v1 the gust amount (0 to 1), the leaf rocking angle
// (radians), rocks per second and the leaf size (world units). The time is `effectTime(k)`.

const windGlsl = /* glsl */ `
const float WIND_TAU = 6.2831853;

// four values in [0, 1) from a cell's integer coordinates
vec4 windHash(vec3 cell) {
    vec4 p = fract(cell.xyzx * vec4(0.1031, 0.1030, 0.0973, 0.1099));
    p += dot(p, p.wzxy + 33.33);
    return fract((p.xxyz + p.yzzw) * p.zywx);
}

// gusts: a slow swell travelling downwind
float windGustiness(vec4 v0, vec4 v1, vec3 p, float t) {
    float swell = 0.5 + 0.5 * sin(WIND_TAU * v0.w * 0.23 * t - dot(p, vec3(v0.x, 0.0, v0.y)) * 0.35);
    return mix(1.0, 0.25 + 1.5 * swell, clamp(v1.x, 0.0, 1.0));
}

// the leaf a point is in: its rotation (a quaternion) and, out, its pivot
vec4 windLeaf(vec4 v0, vec4 v1, vec3 p, float t, float w, float gustiness, out vec3 pivot) {
    float size = max(v1.w, 1e-4);
    vec3 cell = floor(p / size);
    vec4 r = windHash(cell);
    vec4 r2 = windHash(cell + vec3(17.0, 59.0, 31.0));
    pivot = (cell + vec3(0.5) + (r.xyz - 0.5) * 1.5) * size;
    // a mostly horizontal axis across the wind, varied per leaf
    vec3 axis = normalize(vec3(-v0.y, 0.0, v0.x) + (r2.xyz - 0.5) * 1.6);
    float rate = v1.z * (0.6 + 0.8 * r.w);
    float rock = sin(WIND_TAU * rate * t + r2.w * WIND_TAU) * 0.75 + sin(WIND_TAU * rate * 2.13 * t + r.x * 9.0) * 0.25;
    float angle = v1.y * w * gustiness * rock;
    return vec4(axis * sin(angle * 0.5), cos(angle * 0.5));
}

vec3 windOffset(float w, vec4 v0, vec4 v1, vec3 p, float t, float height) {
    vec3 dir = vec3(v0.x, 0.0, v0.y);
    float g = windGustiness(v0, v1, p, t);
    float phase = dot(p, dir) * 0.8;
    float sway = sin(WIND_TAU * v0.w * t - phase) + 0.35 * sin(WIND_TAU * v0.w * 2.7 * t - phase * 1.9 + 1.3);
    vec3 offset = dir * (v0.z * height * height * sway * g * w);
    if (v1.y > 0.0) {
        vec3 pivot;
        vec4 q = windLeaf(v0, v1, p, t, w, g, pivot);
        offset += pivot + effectQuatRotate(q, p - pivot) - p;
    }
    return offset;
}

vec4 windRotation(float w, vec4 v0, vec4 v1, vec3 p, float t) {
    if (v1.y <= 0.0) return vec4(0.0, 0.0, 0.0, 1.0);
    vec3 pivot;
    return windLeaf(v0, v1, p, t, w, windGustiness(v0, v1, p, t), pivot);
}
`;

const windWgsl = /* wgsl */ `
const WIND_TAU: f32 = 6.2831853;

fn windHash(cell: vec3f) -> vec4f {
    var p = fract(cell.xyzx * vec4f(0.1031, 0.1030, 0.0973, 0.1099));
    p += dot(p, p.wzxy + 33.33);
    return fract((p.xxyz + p.yzzw) * p.zywx);
}

fn windGustiness(v0: vec4f, v1: vec4f, p: vec3f, t: f32) -> f32 {
    let swell = 0.5 + 0.5 * sin(WIND_TAU * v0.w * 0.23 * t - dot(p, vec3f(v0.x, 0.0, v0.y)) * 0.35);
    return mix(1.0, 0.25 + 1.5 * swell, clamp(v1.x, 0.0, 1.0));
}

struct WindLeaf {
    rotation: vec4f,
    pivot: vec3f
}

fn windLeaf(v0: vec4f, v1: vec4f, p: vec3f, t: f32, w: f32, gustiness: f32) -> WindLeaf {
    let size = max(v1.w, 1e-4);
    let cell = floor(p / size);
    let r = windHash(cell);
    let r2 = windHash(cell + vec3f(17.0, 59.0, 31.0));
    let pivot = (cell + vec3f(0.5) + (r.xyz - 0.5) * 1.5) * size;
    let axis = normalize(vec3f(-v0.y, 0.0, v0.x) + (r2.xyz - 0.5) * 1.6);
    let rate = v1.z * (0.6 + 0.8 * r.w);
    let rock = sin(WIND_TAU * rate * t + r2.w * WIND_TAU) * 0.75 + sin(WIND_TAU * rate * 2.13 * t + r.x * 9.0) * 0.25;
    let angle = v1.y * w * gustiness * rock;
    return WindLeaf(vec4f(axis * sin(angle * 0.5), cos(angle * 0.5)), pivot);
}

fn windOffset(w: f32, v0: vec4f, v1: vec4f, p: vec3f, t: f32, height: f32) -> vec3f {
    let dir = vec3f(v0.x, 0.0, v0.y);
    let g = windGustiness(v0, v1, p, t);
    let phase = dot(p, dir) * 0.8;
    let sway = sin(WIND_TAU * v0.w * t - phase) + 0.35 * sin(WIND_TAU * v0.w * 2.7 * t - phase * 1.9 + 1.3);
    var offset = dir * (v0.z * height * height * sway * g * w);
    if (v1.y > 0.0) {
        let leaf = windLeaf(v0, v1, p, t, w, g);
        offset = offset + leaf.pivot + effectQuatRotate(leaf.rotation, p - leaf.pivot) - p;
    }
    return offset;
}

fn windRotation(w: f32, v0: vec4f, v1: vec4f, p: vec3f, t: f32) -> vec4f {
    if (v1.y <= 0.0) {
        return vec4f(0.0, 0.0, 0.0, 1.0);
    }
    return windLeaf(v0, v1, p, t, w, windGustiness(v0, v1, p, t)).rotation;
}
`;

/** Sways the gaussians in its volume and rocks them as leaves, over time. */
const wind: EffectType = {
    name: 'wind',
    code: { glsl: windGlsl, wgsl: windWgsl },
    center: {
        glsl: 'return windOffset(w, v0, v1, p, effectTime(k), effectHeight(k, p));',
        wgsl: 'return windOffset(w, v0, v1, p, effectTime(k), effectHeight(k, p));'
    },
    rotation: {
        glsl: 'return windRotation(w, v0, v1, p, effectTime(k));',
        wgsl: 'return windRotation(w, v0, v1, p, effectTime(k));'
    }
};

export { wind };
