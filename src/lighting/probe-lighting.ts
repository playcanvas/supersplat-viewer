import {
    ADDRESS_CLAMP_TO_EDGE,
    BindGroupFormat,
    BindStorageBufferFormat,
    BindStorageTextureFormat,
    BindTextureFormat,
    BindUniformBufferFormat,
    BoundingBox,
    BUFFERUSAGE_COPY_DST,
    Compute,
    FILTER_LINEAR,
    FILTER_NEAREST,
    Mat3,
    Mat4,
    PIXELFORMAT_RGBA16F,
    PIXELFORMAT_RGBA8,
    Quat,
    SAMPLETYPE_FLOAT,
    Shader,
    SHADERLANGUAGE_WGSL,
    SHADERSTAGE_COMPUTE,
    StandardMaterial,
    StorageBuffer,
    Texture,
    TEXTUREDIMENSION_2D,
    TEXTUREDIMENSION_2D_ARRAY,
    TEXTURETYPE_RGBP,
    UniformBufferFormat,
    UniformFormat,
    UNIFORMTYPE_FLOAT,
    UNIFORMTYPE_MAT4,
    UNIFORMTYPE_UINT,
    UNIFORMTYPE_VEC4,
    Vec3
} from 'playcanvas';
import type { AppBase, Entity, GraphicsDevice, RenderComponent } from 'playcanvas';

import type { VoxelLighting } from '../collision/read-voxel';

import {
    PROBE_ATLAS_HEIGHT,
    PROBE_ATLAS_WIDTH,
    PROBE_TRACE_SIZE,
    ambientChunk,
    prefilterWGSL,
    reflectionChunk,
    traceWGSL
} from './probe-wgsl';

/** Spacing of the world lattice the probes sit on, in world units. */
const PROBE_SPACING = 1;

/** Most lattice probes along an axis of one object's grid. */
const MAX_PROBES_PER_AXIS = 8;

/** Most probes the cache holds: layers of its atlas. */
const MAX_PROBES = 1024;

/** The layer-table value of a probe that lights nothing: stuck in the voxels, or not cached. */
const NO_PROBE = 0xffff;

/** Where the lighting's colours start expanding, and what a colour at 1 becomes, by default. */
const HIGHLIGHT_CUTOFF = 0.8;
const HIGHLIGHT_MAX = 64;

// The rate k of the highlight curve c + (1 - c) (e^(k t) - 1) / k that reaches `max` at t = 1, or 0
// when it expands nothing. (e^k - 1) / k rises from 1 at k = 0, so the root is bracketed and bisected
const highlightRate = (cutoff: number, max: number) => {
    const target = (max - cutoff) / (1 - cutoff);
    if (!(target > 1)) return 0;
    let lo = 0;
    let hi = 1;
    while ((Math.exp(hi) - 1) / hi < target) hi *= 2;
    for (let i = 0; i < 60; i++) {
        const mid = (lo + hi) / 2;
        if ((Math.exp(mid) - 1) / mid < target) lo = mid;
        else hi = mid;
    }
    return (lo + hi) / 2;
};

/** The scene's lighting data on the gpu. */
type SceneBuffers = {
    lighting: VoxelLighting;
    voxelSize: number;
    nodes: StorageBuffer;
    leafData: StorageBuffer;
    keys: StorageBuffer;
    colors: StorageBuffer;
    distant: Texture | null;
};

/** A probe of the world lattice, traced once and kept while anything needs it. */
type Probe = {
    /** Its lattice point, in lattice units. */
    point: [number, number, number];
    /** Where it was traced from: the lattice point, or moved out of the lighting voxels. */
    position: Vec3;
    /** Its layer of the atlas, or NO_PROBE when stuck inside the voxels or out of room. */
    layer: number;
    /** The objects whose grids include it; a probe no grid includes can be evicted. */
    refs: number;
    /** When its last grid let go of it, for evicting the longest unused first. */
    released: number;
};

/** An object lit by the lattice probes around it. */
type LitObject = {
    entity: Entity;
    materials: StandardMaterial[];
    /** The lattice range its grid covers: its first point and the points along each axis. */
    lo: [number, number, number];
    dims: [number, number, number];
    /** The probes of its grid, x fastest, and the table of their atlas layers its materials read. */
    probes: Probe[];
    layers: Texture | null;
};

const storageBuffer = (device: GraphicsDevice, data: Uint32Array | Float32Array) => {
    const buffer = new StorageBuffer(device, Math.max(data.byteLength, 4), BUFFERUSAGE_COPY_DST);
    if (data.byteLength > 0) buffer.write(0, data, 0, data.length);
    return buffer;
};

// An object's world bounds: its render components' mesh instances together
const worldBounds = (entity: Entity, out: BoundingBox) => {
    let first = true;
    for (const render of entity.findComponents('render') as RenderComponent[]) {
        for (const instance of render.meshInstances) {
            if (first) out.copy(instance.aabb);
            else out.add(instance.aabb);
            first = false;
        }
    }
    return !first;
};

const SOLID = 0xff000000;

// Whether a world position is inside a lighting voxel: the gpu trace's block query, on the cpu
const insideVoxels = (lighting: VoxelLighting, voxelSize: number, x: number, y: number, z: number) => {
    const blockSize = voxelSize * 4;
    const { originBlock, blocks, nodes, leafData, treeDepth } = lighting;
    if (nodes.length === 0) return false;
    const fx = x / blockSize - originBlock[0];
    const fy = y / blockSize - originBlock[1];
    const fz = z / blockSize - originBlock[2];
    const bx = Math.floor(fx);
    const by = Math.floor(fy);
    const bz = Math.floor(fz);
    if (bx < 0 || by < 0 || bz < 0 || bx >= blocks[0] || by >= blocks[1] || bz >= blocks[2]) return false;
    let index = 0;
    for (let level = treeDepth; level > 0; level--) {
        const node = nodes[index];
        if (node === SOLID) return true;
        const childMask = node >>> 24;
        const l = level - 1;
        const octant = (((bz >> l) & 1) << 2) | (((by >> l) & 1) << 1) | ((bx >> l) & 1);
        if ((childMask & (1 << octant)) === 0) return false;
        let below = childMask & ((1 << octant) - 1);
        let count = 0;
        while (below) {
            count += below & 1;
            below >>= 1;
        }
        index = (node & 0x00ffffff) + count;
    }
    const node = nodes[index];
    if (node === SOLID) return true;
    // a mixed block: the voxel's bit of its 4×4×4
    const vx = Math.min(3, Math.floor((fx - bx) * 4));
    const vy = Math.min(3, Math.floor((fy - by) * 4));
    const vz = Math.min(3, Math.floor((fz - bz) * 4));
    const bit = vz * 16 + vy * 4 + vx;
    const word = bit < 32 ? leafData[node * 2] : leafData[node * 2 + 1];
    return ((word >>> (bit & 31)) & 1) !== 0;
};

// The 26 neighbour directions, nearest first: faces, then edges, then corners
const NEIGHBOURS = (() => {
    const out: [number, number, number][] = [];
    for (let x = -1; x <= 1; x++) {
        for (let y = -1; y <= 1; y++) {
            for (let z = -1; z <= 1; z++) {
                if (x || y || z) out.push([x, y, z]);
            }
        }
    }
    return out.sort(
        (a, b) => Math.abs(a[0]) + Math.abs(a[1]) + Math.abs(a[2]) - (Math.abs(b[0]) + Math.abs(b[1]) + Math.abs(b[2]))
    );
})();

/**
 * Lights the scene's dynamic objects from the voxel file's lighting (WebGPU only), from probes on
 * a fixed world lattice - the equivalent of a baked probe volume, but each probe traced on the gpu
 * the first time an object needs it, then kept while any object's grid includes it, and after that
 * until its atlas layer is wanted. A probe whose lattice point is inside a lighting voxel is moved
 * to the nearest point outside it within half the spacing, or lights nothing when there's none.
 * A probe traces through the lighting voxels, else the distant map, else the sky, prefiltered into
 * a layer of the shared probe atlas. An object's StandardMaterials take their reflections and
 * diffuse ambient from the eight lattice probes around each fragment, blended trilinearly over
 * those that light, so the lighting changes smoothly as the object moves. The sky, the highlight
 * settings or the lighting changing traces every kept probe again.
 */
class ProbeLighting {
    private device: GraphicsDevice;

    private scene: SceneBuffers | null = null;

    private objects = new Map<Entity, LitObject>();

    /** The lattice probes traced, by lattice point. */
    private probes = new Map<string, Probe>();

    /** Atlas layers no probe holds. */
    private freeLayers: number[] = [];

    /** Probes to trace on the next update. */
    private pending = new Set<Probe>();

    /** The probes' prefiltered environments, a layer each; made with the scene's lighting. */
    private atlas: Texture | null = null;

    private capacity: number;

    private trace: Compute;

    private prefilter: Compute;

    /** The trace's probe positions (xyz) and layers (w), and its traced radiance, sized to need. */
    private batchProbes: StorageBuffer | null = null;

    private batchTraced: StorageBuffer | null = null;

    private batchSize = 0;

    /** Counts releases, ordering the probes no grid includes for eviction. */
    private clock = 0;

    private traceShader: Shader;

    private prefilterShader: Shader;

    /** A 1×1 texture bound where there's no distant map or sky, and as the materials' env atlas. */
    private blank: Texture;

    /** A one-layer probe atlas of zeros, and a layer table of no probe, before anything is traced. */
    private blankAtlas: Texture;

    private blankLayers: Texture;

    // the sky the probes were traced with
    private sky: { atlas: Texture | null; rotation: Quat; intensity: number } = {
        atlas: null,
        rotation: new Quat(),
        intensity: 1
    };

    // the lighting's highlight expansion: its cutoff and the curve's rate
    private highlights = { cutoff: HIGHLIGHT_CUTOFF, rate: highlightRate(HIGHLIGHT_CUTOFF, HIGHLIGHT_MAX) };

    private readonly bounds = new BoundingBox();

    private readonly skyRotation = new Mat4();

    constructor(private app: AppBase) {
        const device = app.graphicsDevice;
        this.device = device;
        const limits = (device as unknown as { limits?: { maxTextureArrayLayers?: number } }).limits;
        this.capacity = Math.min(MAX_PROBES, limits?.maxTextureArrayLayers ?? 256);
        this.blank = new Texture(device, {
            name: 'probe-blank',
            width: 1,
            height: 1,
            format: PIXELFORMAT_RGBA8,
            mipmaps: false,
            levels: [new Uint8Array(4)]
        });
        this.blankAtlas = new Texture(device, {
            name: 'probe-blank-atlas',
            width: 1,
            height: 1,
            arrayLength: 1,
            format: PIXELFORMAT_RGBA16F,
            mipmaps: false,
            storage: true
        });
        this.blankLayers = this.layerTable([NO_PROBE]);
        this.traceShader = new Shader(device, {
            name: 'probe-trace',
            shaderLanguage: SHADERLANGUAGE_WGSL,
            cshader: traceWGSL,
            computeUniformBufferFormats: {
                uniforms: new UniformBufferFormat(device, [
                    new UniformFormat('skyRotation', UNIFORMTYPE_MAT4),
                    new UniformFormat('gridMin', UNIFORMTYPE_VEC4),
                    new UniformFormat('numBlocksX', UNIFORMTYPE_UINT),
                    new UniformFormat('numBlocksY', UNIFORMTYPE_UINT),
                    new UniformFormat('numBlocksZ', UNIFORMTYPE_UINT),
                    new UniformFormat('treeDepth', UNIFORMTYPE_UINT),
                    new UniformFormat('numNodes', UNIFORMTYPE_UINT),
                    new UniformFormat('numColors', UNIFORMTYPE_UINT),
                    new UniformFormat('distantSize', UNIFORMTYPE_UINT),
                    new UniformFormat('skyMode', UNIFORMTYPE_UINT),
                    new UniformFormat('numProbes', UNIFORMTYPE_UINT),
                    new UniformFormat('skyIntensity', UNIFORMTYPE_FLOAT),
                    new UniformFormat('highlightCutoff', UNIFORMTYPE_FLOAT),
                    new UniformFormat('highlightRate', UNIFORMTYPE_FLOAT)
                ])
            },
            computeBindGroupFormat: new BindGroupFormat(device, [
                new BindUniformBufferFormat('uniforms', SHADERSTAGE_COMPUTE),
                new BindStorageBufferFormat('nodes', SHADERSTAGE_COMPUTE, true),
                new BindStorageBufferFormat('leafData', SHADERSTAGE_COMPUTE, true),
                new BindStorageBufferFormat('keys', SHADERSTAGE_COMPUTE, true),
                new BindStorageBufferFormat('colors', SHADERSTAGE_COMPUTE, true),
                new BindStorageBufferFormat('probes', SHADERSTAGE_COMPUTE, true),
                new BindStorageBufferFormat('traced', SHADERSTAGE_COMPUTE, false),
                new BindTextureFormat('distantMap', SHADERSTAGE_COMPUTE, TEXTUREDIMENSION_2D, SAMPLETYPE_FLOAT, false),
                new BindTextureFormat('skyAtlas', SHADERSTAGE_COMPUTE, TEXTUREDIMENSION_2D, SAMPLETYPE_FLOAT, false)
            ])
        });
        this.prefilterShader = new Shader(device, {
            name: 'probe-prefilter',
            shaderLanguage: SHADERLANGUAGE_WGSL,
            cshader: prefilterWGSL,
            computeUniformBufferFormats: {
                uniforms: new UniformBufferFormat(device, [new UniformFormat('numProbes', UNIFORMTYPE_UINT)])
            },
            computeBindGroupFormat: new BindGroupFormat(device, [
                new BindUniformBufferFormat('uniforms', SHADERSTAGE_COMPUTE),
                new BindStorageBufferFormat('traced', SHADERSTAGE_COMPUTE, true),
                new BindStorageBufferFormat('probes', SHADERSTAGE_COMPUTE, true),
                new BindStorageTextureFormat('probeAtlas', PIXELFORMAT_RGBA16F, TEXTUREDIMENSION_2D_ARRAY)
            ])
        });
        this.trace = new Compute(device, this.traceShader, 'probe-trace');
        this.prefilter = new Compute(device, this.prefilterShader, 'probe-prefilter');
    }

    /**
     * Takes the scene's lighting voxels, or none: objects are then lit by the scene's environment
     * as usual.
     *
     * @param lighting - The decoded `.voxel.light.bin`, or null.
     * @param voxelSize - The voxel file's voxel size.
     */
    setScene(lighting: VoxelLighting | null, voxelSize: number) {
        this.releaseScene();
        if (lighting) {
            const { device } = this;
            const colors = new Uint32Array(
                lighting.colors.buffer.slice(
                    lighting.colors.byteOffset,
                    lighting.colors.byteOffset + lighting.colors.byteLength
                )
            );
            this.scene = {
                lighting,
                voxelSize,
                nodes: storageBuffer(device, lighting.nodes),
                leafData: storageBuffer(device, lighting.leafData.slice()),
                keys: storageBuffer(device, lighting.keys),
                colors: storageBuffer(device, colors),
                distant: lighting.distant
                    ? new Texture(device, {
                          name: 'probe-distant',
                          width: lighting.distant.size,
                          height: lighting.distant.size,
                          format: PIXELFORMAT_RGBA8,
                          mipmaps: false,
                          minFilter: FILTER_NEAREST,
                          magFilter: FILTER_NEAREST,
                          levels: [lighting.distant.data.slice()]
                      })
                    : null
            };
            this.atlas = new Texture(device, {
                name: 'probe-atlas',
                width: PROBE_ATLAS_WIDTH,
                height: PROBE_ATLAS_HEIGHT,
                arrayLength: this.capacity,
                format: PIXELFORMAT_RGBA16F,
                mipmaps: false,
                storage: true,
                minFilter: FILTER_LINEAR,
                magFilter: FILTER_LINEAR,
                addressU: ADDRESS_CLAMP_TO_EDGE,
                addressV: ADDRESS_CLAMP_TO_EDGE
            });
            this.freeLayers = [];
            for (let i = this.capacity - 1; i >= 0; i--) this.freeLayers.push(i);
        }
        // the grids are placed again, and their probes traced, by the next update
        for (const object of this.objects.values()) {
            object.dims = [0, 0, 0];
            this.applyMaterials(object, !!this.scene);
        }
        this.app.renderNextFrame = true;
    }

    /**
     * Sets how the lighting's colours are expanded for lighting, tracing every probe again when it
     * changes: a colour's brightest channel from `cutoff` up rises exponentially to `max` at 1.
     *
     * @param cutoff - Where the expansion starts, 0 to under 1. Default 0.8.
     * @param max - What a colour at 1 becomes; 1 or less expands nothing. Default 64.
     */
    setHighlights(cutoff = HIGHLIGHT_CUTOFF, max = HIGHLIGHT_MAX) {
        const rate = highlightRate(cutoff, max);
        if (cutoff === this.highlights.cutoff && rate === this.highlights.rate) return;
        this.highlights = { cutoff, rate };
        this.retraceAll();
    }

    /**
     * Lights an object from the lattice probes around it.
     *
     * @param entity - The object: its render components' StandardMaterials are lit, and its world
     * bounds choose the probes.
     */
    add(entity: Entity) {
        if (this.objects.has(entity)) return;
        const materials = new Set<StandardMaterial>();
        for (const render of entity.findComponents('render') as RenderComponent[]) {
            for (const instance of render.meshInstances) {
                if (instance.material instanceof StandardMaterial) materials.add(instance.material);
            }
        }
        const object: LitObject = {
            entity,
            materials: [...materials],
            lo: [0, 0, 0],
            dims: [0, 0, 0],
            probes: [],
            layers: null
        };
        this.objects.set(entity, object);
        this.applyMaterials(object, !!this.scene);
        this.app.renderNextFrame = true;
    }

    /**
     * Stops lighting an object from the probes, letting go of its grid's.
     *
     * @param entity - The object.
     */
    remove(entity: Entity) {
        const object = this.objects.get(entity);
        if (!object) return;
        this.objects.delete(entity);
        this.applyMaterials(object, false);
        this.release(object.probes);
        object.layers?.destroy();
    }

    /**
     * Moves each object's grid to the lattice range its bounds cover, and traces the probes not yet
     * traced, or all when the sky changed; called before each render.
     */
    update() {
        const { scene } = this;
        if (!scene || this.objects.size === 0) return;
        const sky = this.app.scene;
        if (
            sky.envAtlas !== this.sky.atlas ||
            !sky.skyboxRotation.equals(this.sky.rotation) ||
            sky.skyboxIntensity !== this.sky.intensity
        ) {
            this.sky.atlas = sky.envAtlas;
            this.sky.rotation.copy(sky.skyboxRotation);
            this.sky.intensity = sky.skyboxIntensity;
            this.retraceAll();
        }
        for (const object of this.objects.values()) {
            if (worldBounds(object.entity, this.bounds)) this.place(object, scene);
        }
        if (this.pending.size) this.dispatch(scene);
    }

    destroy() {
        for (const entity of [...this.objects.keys()]) this.remove(entity);
        this.releaseScene();
        this.trace.destroy();
        this.prefilter.destroy();
        this.batchProbes?.destroy();
        this.batchTraced?.destroy();
        this.traceShader.destroy();
        this.prefilterShader.destroy();
        this.blank.destroy();
        this.blankAtlas.destroy();
        this.blankLayers.destroy();
    }

    // Gives an object the grid of lattice probes its bounds lie in, when that changed: the probes
    // around every point inside, at most MAX_PROBES_PER_AXIS along an axis (centred on its bounds)
    private place(object: LitObject, scene: SceneBuffers) {
        const { center, halfExtents } = this.bounds;
        const lo: [number, number, number] = [0, 0, 0];
        const dims: [number, number, number] = [0, 0, 0];
        const c = [center.x, center.y, center.z];
        const h = [halfExtents.x, halfExtents.y, halfExtents.z];
        for (let a = 0; a < 3; a++) {
            const first = Math.floor((c[a] - h[a]) / PROBE_SPACING);
            const last = Math.max(first + 1, Math.ceil((c[a] + h[a]) / PROBE_SPACING));
            const n = Math.min(MAX_PROBES_PER_AXIS, last - first + 1);
            lo[a] = n < last - first + 1 ? Math.round(c[a] / PROBE_SPACING - (n - 1) / 2) : first;
            dims[a] = n;
        }
        if (lo.every((v, a) => v === object.lo[a]) && dims.every((v, a) => v === object.dims[a])) return;

        const probes: Probe[] = [];
        for (let z = 0; z < dims[2]; z++) {
            for (let y = 0; y < dims[1]; y++) {
                for (let x = 0; x < dims[0]; x++) {
                    probes.push(this.acquire(lo[0] + x, lo[1] + y, lo[2] + z, scene));
                }
            }
        }
        // let go of the old grid after taking the new, so the probes both share are kept
        this.release(object.probes);
        object.lo = lo;
        object.dims = dims;
        object.probes = probes;
        this.updateLayers(object);
    }

    // A lattice probe, kept or newly placed and queued to trace, held by one more grid
    private acquire(x: number, y: number, z: number, scene: SceneBuffers) {
        const key = `${x},${y},${z}`;
        let probe = this.probes.get(key);
        if (!probe) {
            const position = this.relocate(x * PROBE_SPACING, y * PROBE_SPACING, z * PROBE_SPACING, scene);
            probe = { point: [x, y, z], position: position ?? new Vec3(), layer: NO_PROBE, refs: 0, released: 0 };
            this.probes.set(key, probe);
            if (position) {
                probe.layer = this.allocateLayer();
                if (probe.layer !== NO_PROBE) this.pending.add(probe);
            }
        }
        probe.refs++;
        return probe;
    }

    private release(probes: Probe[]) {
        this.clock++;
        for (const probe of probes) {
            if (--probe.refs === 0) probe.released = this.clock;
        }
    }

    // A free atlas layer, else the layer of the probe no grid has held for longest, else none
    private allocateLayer() {
        const free = this.freeLayers.pop();
        if (free !== undefined) return free;
        let oldest: Probe | null = null;
        for (const probe of this.probes.values()) {
            if (probe.refs === 0 && probe.layer !== NO_PROBE && (!oldest || probe.released < oldest.released)) {
                oldest = probe;
            }
        }
        if (!oldest) return NO_PROBE;
        const { layer } = oldest;
        this.probes.delete(oldest.point.join(','));
        this.pending.delete(oldest);
        return layer;
    }

    // Where a probe at a lattice point traces from: the point itself when it's outside the lighting
    // voxels, else the nearest point outside them, a voxel step at a time up to half the spacing,
    // or null when there's none
    private relocate(x: number, y: number, z: number, scene: SceneBuffers) {
        const { lighting, voxelSize } = scene;
        if (!insideVoxels(lighting, voxelSize, x, y, z)) return new Vec3(x, y, z);
        const steps = Math.max(1, Math.floor((PROBE_SPACING * 0.5) / voxelSize));
        for (let r = 1; r <= steps; r++) {
            const d = r * voxelSize;
            for (const [nx, ny, nz] of NEIGHBOURS) {
                const px = x + nx * d;
                const py = y + ny * d;
                const pz = z + nz * d;
                if (!insideVoxels(lighting, voxelSize, px, py, pz)) return new Vec3(px, py, pz);
            }
        }
        return null;
    }

    // Traces every probe a grid holds again, in place; the others are let go
    private retraceAll() {
        for (const [key, probe] of this.probes) {
            if (probe.refs > 0) {
                if (probe.layer !== NO_PROBE) this.pending.add(probe);
            } else {
                if (probe.layer !== NO_PROBE) this.freeLayers.push(probe.layer);
                this.probes.delete(key);
                this.pending.delete(probe);
            }
        }
        this.app.renderNextFrame = true;
    }

    // Traces and prefilters the pending probes into their atlas layers, in one dispatch
    private dispatch(scene: SceneBuffers) {
        const { device, trace, prefilter } = this;
        const batch = [...this.pending];
        this.pending.clear();
        const count = batch.length;
        if (count > this.batchSize) {
            this.batchProbes?.destroy();
            this.batchTraced?.destroy();
            this.batchSize = count;
            this.batchProbes = new StorageBuffer(device, count * 16, BUFFERUSAGE_COPY_DST);
            this.batchTraced = new StorageBuffer(device, count * PROBE_TRACE_SIZE * PROBE_TRACE_SIZE * 16);
        }
        const data = new Float32Array(count * 4);
        batch.forEach((probe, i) => {
            data[i * 4] = probe.position.x;
            data[i * 4 + 1] = probe.position.y;
            data[i * 4 + 2] = probe.position.z;
            data[i * 4 + 3] = probe.layer;
        });
        this.batchProbes!.write(0, data, 0, data.length);

        const { lighting } = scene;
        const blockSize = scene.voxelSize * 4;
        trace.setParameter('skyRotation', this.skyRotationData());
        trace.setParameter('gridMin', [
            lighting.originBlock[0] * blockSize,
            lighting.originBlock[1] * blockSize,
            lighting.originBlock[2] * blockSize,
            scene.voxelSize
        ]);
        trace.setParameter('numBlocksX', lighting.blocks[0]);
        trace.setParameter('numBlocksY', lighting.blocks[1]);
        trace.setParameter('numBlocksZ', lighting.blocks[2]);
        trace.setParameter('treeDepth', lighting.treeDepth);
        trace.setParameter('numNodes', lighting.nodes.length);
        trace.setParameter('numColors', lighting.keys.length);
        trace.setParameter('distantSize', lighting.distant?.size ?? 0);
        const atlas = this.app.scene.envAtlas;
        trace.setParameter('skyMode', atlas ? (atlas.type === TEXTURETYPE_RGBP ? 2 : 1) : 0);
        trace.setParameter('numProbes', count);
        trace.setParameter('skyIntensity', this.app.scene.skyboxIntensity);
        trace.setParameter('highlightCutoff', this.highlights.cutoff);
        trace.setParameter('highlightRate', this.highlights.rate);
        trace.setParameter('nodes', scene.nodes);
        trace.setParameter('leafData', scene.leafData);
        trace.setParameter('keys', scene.keys);
        trace.setParameter('colors', scene.colors);
        trace.setParameter('probes', this.batchProbes!);
        trace.setParameter('traced', this.batchTraced!);
        trace.setParameter('distantMap', scene.distant ?? this.blank);
        trace.setParameter('skyAtlas', atlas ?? this.blank);
        trace.setupDispatch(Math.ceil(PROBE_TRACE_SIZE / 8), Math.ceil(PROBE_TRACE_SIZE / 8), count);

        prefilter.setParameter('numProbes', count);
        prefilter.setParameter('traced', this.batchTraced!);
        prefilter.setParameter('probes', this.batchProbes!);
        prefilter.setParameter('probeAtlas', this.atlas!);
        prefilter.setupDispatch(Math.ceil(PROBE_ATLAS_WIDTH / 8), Math.ceil(PROBE_ATLAS_HEIGHT / 8), count);

        device.computeDispatch([trace, prefilter], 'probe-lighting');
        this.app.renderNextFrame = true;
    }

    // A layer table: each entry's atlas layer in two bytes, low then high, NO_PROBE lighting nothing
    private layerTable(layers: number[]) {
        const data = new Uint8Array(layers.length * 4);
        layers.forEach((layer, i) => {
            data[i * 4] = layer & 0xff;
            data[i * 4 + 1] = layer >> 8;
        });
        return new Texture(this.device, {
            name: 'probe-layers',
            width: layers.length,
            height: 1,
            format: PIXELFORMAT_RGBA8,
            mipmaps: false,
            minFilter: FILTER_NEAREST,
            magFilter: FILTER_NEAREST,
            levels: [data]
        });
    }

    // Points an object's materials at its grid: the lattice range and its probes' layers
    private updateLayers(object: LitObject) {
        object.layers?.destroy();
        object.layers = this.layerTable(object.probes.map((probe) => probe.layer));
        const min = object.lo.map((v) => v * PROBE_SPACING);
        for (const material of object.materials) {
            material.setParameter('probeAtlas', this.atlas ?? this.blankAtlas);
            material.setParameter('probeLayers', object.layers);
            material.setParameter('probeGridMin', min);
            material.setParameter('probeGridStep', [PROBE_SPACING, PROBE_SPACING, PROBE_SPACING]);
            material.setParameter('probeGridDims', object.dims);
        }
        this.app.renderNextFrame = true;
    }

    // The scene's sky rotation as its materials apply it (the inverse of the skybox rotation,
    // multiplying a direction from the left), in the upper 3×3 of a mat4
    private skyRotationData() {
        const m3 = new Mat3();
        if (!this.app.scene.skyboxRotation.equals(Quat.IDENTITY)) {
            m3.invertMat4(new Mat4().setTRS(Vec3.ZERO, this.app.scene.skyboxRotation, Vec3.ONE));
        }
        const d = m3.data;
        const out = this.skyRotation.data;
        out.set([d[0], d[1], d[2], 0, d[3], d[4], d[5], 0, d[6], d[7], d[8], 0, 0, 0, 0, 1]);
        return out;
    }

    // Lights an object's materials from its probes, or puts them back on the scene's environment.
    // Their own env atlas, which the probe chunks never read, selects the env atlas reflection path
    // whether or not the scene has a sky; the probes are all their light, so the viewer's fixed
    // directional light, which isn't the scene's, doesn't reach them
    private applyMaterials(object: LitObject, lit: boolean) {
        for (const material of object.materials) {
            const chunks = material.getShaderChunks(SHADERLANGUAGE_WGSL);
            if (lit) {
                chunks.set('reflectionEnvPS', reflectionChunk);
                chunks.set('ambientPS', ambientChunk);
                // the chunks' engine API version, which the debug engine checks them against
                material.shaderChunksVersion = '2.23';
                material.envAtlas = this.blank;
                material.useLighting = false;
                // lights nothing until its grid is placed
                material.setParameter('probeAtlas', this.blankAtlas);
                material.setParameter('probeLayers', this.blankLayers);
                material.setParameter('probeGridMin', [0, 0, 0]);
                material.setParameter('probeGridStep', [1, 1, 1]);
                material.setParameter('probeGridDims', [1, 1, 1]);
            } else {
                chunks.delete('reflectionEnvPS');
                chunks.delete('ambientPS');
                material.envAtlas = null;
                material.useLighting = true;
            }
            material.update();
        }
    }

    // Drops the lighting and every probe traced from it; the grids are placed again with the next
    private releaseScene() {
        for (const object of this.objects.values()) {
            this.release(object.probes);
            object.probes = [];
            object.layers?.destroy();
            object.layers = null;
        }
        this.probes.clear();
        this.pending.clear();
        this.freeLayers = [];
        this.atlas?.destroy();
        this.atlas = null;
        const { scene } = this;
        if (!scene) return;
        this.scene = null;
        scene.nodes.destroy();
        scene.leafData.destroy();
        scene.keys.destroy();
        scene.colors.destroy();
        scene.distant?.destroy();
    }
}

export { ProbeLighting };
