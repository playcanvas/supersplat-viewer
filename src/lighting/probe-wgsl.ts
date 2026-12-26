// WGSL for the lighting probes (WebGPU only): the trace and prefilter compute passes, and the
// chunks that light a StandardMaterial from the world-lattice probes around an object.
//
// A probe is a layer of the shared probe atlas, 48×32 texels of half float, in four octahedral
// regions (y up: the upper hemisphere is the inner diamond, the lower folds into the corners),
// each with a one-texel border so bilinear filtering stays in it:
//   level 0  (0, 0)   32×32  radiance as traced, distance to the hit in alpha
//   level 1  (32, 0)  16×16  glossy, a Phong lobe of power PROBE_POWER1
//   level 2  (32, 16)  8×8   rough, power PROBE_POWER2
//   level 3  (40, 16)  8×8   cosine-weighted: irradiance for diffuse, and the roughest reflection

/** Probe atlas size in texels. */
const PROBE_ATLAS_WIDTH = 48;
const PROBE_ATLAS_HEIGHT = 32;

/** Traced directions per side: level 0's interior. */
const PROBE_TRACE_SIZE = 30;

// The octahedral mapping both passes and the chunks share: [0,1]² <-> unit direction, y up
const octahedral = /* wgsl */ `
fn probeOctDecode(uv: vec2f) -> vec3f {
    var x = 2.0 * uv.x - 1.0;
    var z = 2.0 * uv.y - 1.0;
    let y = 1.0 - abs(x) - abs(z);
    if (y < 0.0) {
        let fx = (1.0 - abs(z)) * select(-1.0, 1.0, x >= 0.0);
        let fz = (1.0 - abs(x)) * select(-1.0, 1.0, z >= 0.0);
        x = fx;
        z = fz;
    }
    return vec3f(x, y, z);
}

fn probeOctEncode(d: vec3f) -> vec2f {
    var p = d.xz / (abs(d.x) + abs(d.y) + abs(d.z));
    if (d.y < 0.0) {
        p = (1.0 - abs(p.yx)) * select(vec2f(-1.0), vec2f(1.0), p >= vec2f(0.0));
    }
    return p * 0.5 + 0.5;
}
`;

// ---------------------------------------------------------------------------
// Trace: one thread per direction of each probe, through the lighting voxels, else the distant
// map, else the sky (the scene's environment atlas)
// ---------------------------------------------------------------------------

const traceWGSL = /* wgsl */ `
const SOLID: u32 = 0xFF000000u;
const T: u32 = ${PROBE_TRACE_SIZE}u;
const SKY_DISTANCE: f32 = 10000.0;
const MAX_STEPS: u32 = 1024u;

struct Uniforms {
    skyRotation: mat4x4f,
    gridMin: vec4f,
    numBlocksX: u32,
    numBlocksY: u32,
    numBlocksZ: u32,
    treeDepth: u32,
    numNodes: u32,
    numColors: u32,
    distantSize: u32,
    skyMode: u32,
    numProbes: u32,
    skyIntensity: f32,
    highlightCutoff: f32,
    highlightRate: f32
};

@group(0) @binding(0) var<uniform> uniforms: Uniforms;
@group(0) @binding(1) var<storage, read> nodes: array<u32>;
@group(0) @binding(2) var<storage, read> leafData: array<u32>;
@group(0) @binding(3) var<storage, read> keys: array<u32>;
@group(0) @binding(4) var<storage, read> colors: array<u32>;
@group(0) @binding(5) var<storage, read> probes: array<vec4f>;
@group(0) @binding(6) var<storage, read_write> traced: array<vec4f>;
@group(0) @binding(7) var distantMap: texture_2d<f32>;
@group(0) @binding(8) var skyAtlas: texture_2d<f32>;

${octahedral}

fn decodeRGBP(raw: vec4f) -> vec3f {
    let c = raw.rgb * (8.0 - 7.0 * raw.a);
    return c * c;
}

// A splat colour as light: its brightest channel m from the cutoff c up expanded, the hue kept, to
// c + (1 - c) (e^(k t) - 1) / k for t = (m - c) / (1 - c), which leaves c at slope 1 and reaches the
// max at m = 1 (k solved for it on the cpu; 0 expands nothing); above 1 a colour scales on from there
fn expandHighlights(color: vec3f) -> vec3f {
    let m = max(max(color.r, color.g), color.b);
    let c = uniforms.highlightCutoff;
    let k = uniforms.highlightRate;
    if (k <= 0.0 || m <= c) {
        return color;
    }
    let t = (min(m, 1.0) - c) / (1.0 - c);
    let expanded = (c + (1.0 - c) * (exp(k * t) - 1.0) / k) * max(m, 1.0);
    return color * (expanded / m);
}

// The node of block (bx, by, bz): vec2u(result, level) with result 0 empty, 1 solid, 2 + i the
// mixed leaf i, and level the cell level of an empty or solid node (2^level blocks a side)
fn queryBlock(bx: i32, by: i32, bz: i32) -> vec2u {
    if (uniforms.numNodes == 0u) {
        return vec2u(0u, uniforms.treeDepth);
    }
    var index: u32 = 0u;
    for (var level: i32 = i32(uniforms.treeDepth); level > 0; level--) {
        let node = nodes[index];
        if (node == SOLID) {
            return vec2u(1u, u32(level));
        }
        let childMask = node >> 24u;
        let l = u32(level - 1);
        let octant = (((u32(bz) >> l) & 1u) << 2u) | (((u32(by) >> l) & 1u) << 1u) | ((u32(bx) >> l) & 1u);
        if ((childMask & (1u << octant)) == 0u) {
            return vec2u(0u, l);
        }
        index = (node & 0x00FFFFFFu) + countOneBits(childMask & ((1u << octant) - 1u));
    }
    let node = nodes[index];
    if (node == SOLID) {
        return vec2u(1u, 0u);
    }
    return vec2u(2u + node, 0u);
}

// A block's colour by binary search of the sorted keys
fn blockColor(bx: i32, by: i32, bz: i32) -> vec3f {
    let key = u32(bx) + uniforms.numBlocksX * (u32(by) + uniforms.numBlocksY * u32(bz));
    var lo: u32 = 0u;
    var hi: u32 = uniforms.numColors;
    while (lo < hi) {
        let mid = (lo + hi) / 2u;
        if (keys[mid] < key) {
            lo = mid + 1u;
        } else {
            hi = mid;
        }
    }
    if (lo < uniforms.numColors && keys[lo] == key) {
        return expandHighlights(decodeRGBP(unpack4x8unorm(colors[lo])));
    }
    return vec3f(0.0);
}

fn intersectBox(ro: vec3f, invDir: vec3f, bmin: vec3f, bmax: vec3f) -> vec2f {
    let t1 = (bmin - ro) * invDir;
    let t2 = (bmax - ro) * invDir;
    let tmin = min(t1, t2);
    let tmax = max(t1, t2);
    return vec2f(max(max(tmin.x, tmin.y), tmin.z), min(min(tmax.x, tmax.y), tmax.z));
}

// The sky in a direction, as the scene's materials see it: rotated as the skybox is, from the
// sharp level of the environment atlas (the top half, equirect), times its intensity
fn sky(dir: vec3f) -> vec3f {
    if (uniforms.skyMode == 0u) {
        return vec3f(0.0);
    }
    let r = uniforms.skyRotation;
    let d = (dir * mat3x3f(r[0].xyz, r[1].xyz, r[2].xyz)) * vec3f(-1.0, 1.0, 1.0);
    let PI = 3.141592653589793;
    let s = vec2f(select(0.0, atan2(d.x, d.z), any(d.xz != vec2f(0.0))), asin(clamp(d.y, -1.0, 1.0)));
    let uv = s / vec2f(2.0 * PI, PI) + 0.5;
    let size = vec2f(textureDimensions(skyAtlas));
    let seam = 1.0 / size.x;
    let coord = vec2f(mix(seam, 1.0 - seam, uv.x), mix(seam, 0.5 - seam, 1.0 - uv.y));
    let texel = clamp(vec2i(coord * size), vec2i(0), vec2i(size) - 1);
    let raw = textureLoad(skyAtlas, texel, 0);
    let linear = select(raw.rgb, decodeRGBP(raw), uniforms.skyMode == 2u);
    return linear * uniforms.skyIntensity;
}

// What a ray leaving the lighting grid sees: the distant map where it's covered, else the sky
fn beyond(dir: vec3f) -> vec3f {
    if (uniforms.distantSize > 0u) {
        let n = i32(uniforms.distantSize);
        let texel = clamp(vec2i(probeOctEncode(dir) * f32(n)), vec2i(0), vec2i(n - 1));
        let raw = textureLoad(distantMap, texel, 0);
        if (any(raw != vec4f(0.0))) {
            return expandHighlights(decodeRGBP(raw));
        }
    }
    return sky(dir);
}

// Radiance along a ray, and the distance to what it hit
fn trace(ro: vec3f, rd: vec3f) -> vec4f {
    let voxel = uniforms.gridMin.w;
    let blockSize = voxel * 4.0;
    let nb = vec3i(i32(uniforms.numBlocksX), i32(uniforms.numBlocksY), i32(uniforms.numBlocksZ));
    let gridMin = uniforms.gridMin.xyz;
    let gridMax = gridMin + vec3f(nb) * blockSize;
    let invDir = 1.0 / rd;
    let hit = intersectBox(ro, invDir, gridMin, gridMax);
    if (max(hit.x, 0.0) > hit.y || uniforms.numNodes == 0u) {
        return vec4f(beyond(rd), SKY_DISTANCE);
    }
    let entry = ro + rd * (max(hit.x, 0.0) + 1e-4);
    let eb = (entry - gridMin) / blockSize;
    var b = clamp(vec3i(floor(eb)), vec3i(0), nb - 1);
    let stepB = vec3i(select(vec3i(-1), vec3i(1), rd >= vec3f(0.0)));
    let tDelta = abs(vec3f(blockSize) * invDir);
    let bMin = gridMin + vec3f(b) * blockSize;
    var tMax = (select(bMin, bMin + blockSize, rd >= vec3f(0.0)) - ro) * invDir;

    for (var step: u32 = 0u; step < MAX_STEPS; step++) {
        let q = queryBlock(b.x, b.y, b.z);
        if (q.x == 0u) {
            // an empty cell: step across it, then carry on from the block that leaves it
            let cell = i32(1u << q.y);
            let cellMin = b & vec3i(~(cell - 1));
            for (var s: u32 = 0u; s < 256u; s++) {
                if (tMax.x < tMax.y && tMax.x < tMax.z) {
                    b.x += stepB.x;
                    tMax.x += tDelta.x;
                    if (b.x < cellMin.x || b.x >= cellMin.x + cell) { break; }
                } else if (tMax.y < tMax.z) {
                    b.y += stepB.y;
                    tMax.y += tDelta.y;
                    if (b.y < cellMin.y || b.y >= cellMin.y + cell) { break; }
                } else {
                    b.z += stepB.z;
                    tMax.z += tDelta.z;
                    if (b.z < cellMin.z || b.z >= cellMin.z + cell) { break; }
                }
            }
        } else {
            let blockOrigin = gridMin + vec3f(b) * blockSize;
            let bh = intersectBox(ro, invDir, blockOrigin, blockOrigin + blockSize);
            let tEntry = max(bh.x, 0.0);
            if (q.x == 1u) {
                return vec4f(blockColor(b.x, b.y, b.z), tEntry);
            }
            // a mixed block: the voxels along the ray within it
            let lo = leafData[(q.x - 2u) * 2u];
            let hi = leafData[(q.x - 2u) * 2u + 1u];
            let local = (ro + rd * (tEntry + 1e-4) - blockOrigin) / voxel;
            var v = clamp(vec3i(floor(local)), vec3i(0), vec3i(3));
            let vDelta = abs(vec3f(voxel) * invDir);
            let vMin = blockOrigin + vec3f(v) * voxel;
            var vMax = (select(vMin, vMin + voxel, rd >= vec3f(0.0)) - ro) * invDir;
            var vt = tEntry;
            for (var vs: u32 = 0u; vs < 12u; vs++) {
                let bit = u32(v.z * 16 + v.y * 4 + v.x);
                let solid = select((hi >> (bit - 32u)) & 1u, (lo >> bit) & 1u, bit < 32u) != 0u;
                if (solid) {
                    return vec4f(blockColor(b.x, b.y, b.z), vt);
                }
                if (vMax.x < vMax.y && vMax.x < vMax.z) {
                    vt = vMax.x;
                    v.x += stepB.x;
                    vMax.x += vDelta.x;
                } else if (vMax.y < vMax.z) {
                    vt = vMax.y;
                    v.y += stepB.y;
                    vMax.y += vDelta.y;
                } else {
                    vt = vMax.z;
                    v.z += stepB.z;
                    vMax.z += vDelta.z;
                }
                if (any(v < vec3i(0)) || any(v > vec3i(3))) { break; }
            }
            if (tMax.x < tMax.y && tMax.x < tMax.z) {
                b.x += stepB.x;
                tMax.x += tDelta.x;
            } else if (tMax.y < tMax.z) {
                b.y += stepB.y;
                tMax.y += tDelta.y;
            } else {
                b.z += stepB.z;
                tMax.z += tDelta.z;
            }
        }
        if (any(b < vec3i(0)) || any(b >= nb)) {
            break;
        }
    }
    return vec4f(beyond(rd), SKY_DISTANCE);
}

@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) gid: vec3u) {
    if (gid.x >= T || gid.y >= T || gid.z >= uniforms.numProbes) {
        return;
    }
    let uv = (vec2f(gid.xy) + 0.5) / f32(T);
    let dir = normalize(probeOctDecode(uv));
    traced[(gid.z * T + gid.y) * T + gid.x] = trace(probes[gid.z].xyz, dir);
}
`;

// ---------------------------------------------------------------------------
// Prefilter: each texel of the probe atlas from the traced directions: level 0 copied (borders
// from across the octahedral seams), the others convolved with their lobe
// ---------------------------------------------------------------------------

/** Phong lobe powers of the glossy and rough levels. */
const PROBE_POWER1 = 64;
const PROBE_POWER2 = 12;

const prefilterWGSL = /* wgsl */ `
const T: u32 = ${PROBE_TRACE_SIZE}u;

struct Uniforms {
    numProbes: u32
};

@group(0) @binding(0) var<uniform> uniforms: Uniforms;
@group(0) @binding(1) var<storage, read> traced: array<vec4f>;
// each probe's position (xyz) and atlas layer (w)
@group(0) @binding(2) var<storage, read> probes: array<vec4f>;
@group(0) @binding(3) var probeAtlas: texture_storage_2d_array<rgba16float, write>;

${octahedral}

// A region texel's direction: its centre over the region's interior, wrapped across the
// octahedral seams for the border texels
fn texelDir(local: vec2u, size: u32) -> vec3f {
    let inner = f32(size - 2u);
    var uv = (vec2f(local) - 0.5) / inner;
    if (uv.x < 0.0) { uv = vec2f(-uv.x, 1.0 - uv.y); }
    if (uv.x > 1.0) { uv = vec2f(2.0 - uv.x, 1.0 - uv.y); }
    if (uv.y < 0.0) { uv = vec2f(1.0 - uv.x, -uv.y); }
    if (uv.y > 1.0) { uv = vec2f(1.0 - uv.x, 2.0 - uv.y); }
    return normalize(probeOctDecode(uv));
}

@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) gid: vec3u) {
    if (gid.x >= ${PROBE_ATLAS_WIDTH}u || gid.y >= ${PROBE_ATLAS_HEIGHT}u || gid.z >= uniforms.numProbes) {
        return;
    }
    var origin = vec2u(0u, 0u);
    var size = 32u;
    var power = 0.0;
    if (gid.x >= 32u) {
        if (gid.y < 16u) {
            origin = vec2u(32u, 0u);
            size = 16u;
            power = ${PROBE_POWER1}.0;
        } else if (gid.y < 24u) {
            origin = vec2u(select(32u, 40u, gid.x >= 40u), 16u);
            size = 8u;
            power = select(${PROBE_POWER2}.0, 1.0, gid.x >= 40u);
        } else {
            return;
        }
    }
    let dir = texelDir(gid.xy - origin, size);
    let base = gid.z * T * T;
    var result: vec4f;
    if (power == 0.0) {
        let t = clamp(vec2u(probeOctEncode(dir) * f32(T)), vec2u(0u), vec2u(T - 1u));
        result = traced[base + t.y * T + t.x];
    } else {
        // the lobe about dir over every traced direction, each weighted by its solid angle
        // (on the octahedron, 1 / |p|^3 for its unnormalised point p)
        var sum = vec3f(0.0);
        var weight = 0.0;
        for (var j: u32 = 0u; j < T; j++) {
            for (var i: u32 = 0u; i < T; i++) {
                let p = probeOctDecode((vec2f(f32(i), f32(j)) + 0.5) / f32(T));
                let len = length(p);
                let c = max(dot(dir, p / len), 0.0);
                if (c <= 0.0) { continue; }
                let w = pow(c, power) / (len * len * len);
                sum += w * traced[base + j * T + i].rgb;
                weight += w;
            }
        }
        result = vec4f(sum / max(weight, 1e-8), 1.0);
    }
    // within half float, which a large highlight max could pass
    textureStore(probeAtlas, vec2i(gid.xy), i32(probes[gid.z].w), min(result, vec4f(65504.0)));
}
`;

// ---------------------------------------------------------------------------
// StandardMaterial chunks: the environment from the world-lattice probes around each fragment,
// blended trilinearly over the eight corners of its lattice cell that light. An object's grid is
// the lattice range its bounds lie in; its layer table gives each grid point's atlas layer, in two
// bytes, 0xFFFF where the probe lights nothing (stuck inside the voxels)
// ---------------------------------------------------------------------------

const probeGridChunk = /* wgsl */ `
#ifndef PROBE_GRID
#define PROBE_GRID
var probeAtlas: texture_2d_array<f32>;
var probeAtlasSampler: sampler;
var probeLayers: texture_2d<f32>;
var probeLayersSampler: sampler;
uniform probeGridMin: vec3f;
uniform probeGridStep: vec3f;
uniform probeGridDims: vec3f;
${octahedral}
// the fragment's eight corner probes, worked out once for every sample
var<private> probeReady: bool = false;
var<private> probeLayer: array<i32, 8>;
var<private> probeWeight: array<f32, 8>;
fn probePrepare() {
    if (probeReady) { return; }
    probeReady = true;
    let dims = uniform.probeGridDims;
    let g = clamp((vPositionW - uniform.probeGridMin) / uniform.probeGridStep, vec3f(0.0), dims - 1.0);
    let i0 = floor(g);
    let f = g - i0;
    let i1 = min(i0 + 1.0, dims - 1.0);
    var total = 0.0;
    for (var c: u32 = 0u; c < 8u; c++) {
        let pick = vec3<bool>((c & 1u) != 0u, (c & 2u) != 0u, (c & 4u) != 0u);
        let w3 = select(1.0 - f, f, pick);
        let idx = select(i0, i1, pick);
        let entry = textureLoad(probeLayers, vec2i(i32(idx.x + dims.x * (idx.y + dims.y * idx.z)), 0), 0);
        let layer = round(entry.r * 255.0) + round(entry.g * 255.0) * 256.0;
        let w = select(w3.x * w3.y * w3.z, 0.0, layer >= 65535.0);
        probeLayer[c] = i32(layer);
        probeWeight[c] = w;
        total += w;
    }
    let scale = select(0.0, 1.0 / total, total > 0.0);
    for (var c: u32 = 0u; c < 8u; c++) {
        probeWeight[c] *= scale;
    }
}
// region (x, y, size) of level 0 to 3
fn probeRegion(level: f32) -> vec3f {
    if (level < 0.5) { return vec3f(0.0, 0.0, 32.0); }
    if (level < 1.5) { return vec3f(32.0, 0.0, 16.0); }
    if (level < 2.5) { return vec3f(32.0, 16.0, 8.0); }
    return vec3f(40.0, 16.0, 8.0);
}
fn probeSample(dir: vec3f, level: f32) -> vec3f {
    probePrepare();
    let region = probeRegion(level);
    let oct = probeOctEncode(normalize(dir));
    let uv = (region.xy + 1.0 + oct * (region.z - 2.0)) / vec2f(${PROBE_ATLAS_WIDTH}.0, ${PROBE_ATLAS_HEIGHT}.0);
    var sum = vec3f(0.0);
    for (var c: u32 = 0u; c < 8u; c++) {
        let w = probeWeight[c];
        if (w <= 0.0) { continue; }
        sum += w * textureSampleLevel(probeAtlas, probeAtlasSampler, uv, probeLayer[c], 0.0).rgb;
    }
    return sum;
}
#endif
`;

const reflectionChunk = /* wgsl */ `
${probeGridChunk}
uniform material_reflectivity: f32;
fn calcReflection(reflDir: vec3f, gloss: f32) -> vec3f {
    let level = saturate(1.0 - gloss) * 3.0;
    let i = min(floor(level), 2.0);
    return mix(probeSample(reflDir, i), probeSample(reflDir, i + 1.0), level - i);
}
fn addReflection(reflDir: vec3f, gloss: f32) {
    dReflection = dReflection + vec4f(calcReflection(reflDir, gloss), uniform.material_reflectivity);
}
`;

const ambientChunk = /* wgsl */ `
${probeGridChunk}
fn addAmbient(worldNormal: vec3f) {
    dDiffuseLight += probeSample(worldNormal, 3.0);
}
`;

export {
    PROBE_ATLAS_HEIGHT,
    PROBE_ATLAS_WIDTH,
    PROBE_TRACE_SIZE,
    ambientChunk,
    prefilterWGSL,
    reflectionChunk,
    traceWGSL
};
