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

/** Target spacing of an object's probes, in world units. */
const PROBE_SPACING = 1;

/** Most probes along an axis of an object's grid. */
const MAX_PROBES_PER_AXIS = 4;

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

/** An object lit by its own probe grid. */
type LitObject = {
    entity: Entity;
    materials: StandardMaterial[];
    trace: Compute;
    prefilter: Compute;
    /** Probe positions (xyz, w unused), and the traced radiance of each probe's directions. */
    probes: StorageBuffer | null;
    traced: StorageBuffer | null;
    atlas: Texture | null;
    dims: [number, number, number];
    /** The bounds the probes were last traced for, or null to trace. */
    tracedBounds: BoundingBox | null;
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

/**
 * Lights the scene's dynamic objects from the voxel file's lighting (WebGPU only). Each object
 * gets a small grid of probes sized to its bounds (one probe for a small object), traced on the
 * gpu through the lighting voxels, else the distant map, else the sky, and prefiltered into its
 * own probe atlas; its StandardMaterials then take their reflections and diffuse ambient from
 * the probes around each fragment. An object is traced again when it moves by more than a block,
 * and every object when the sky changes.
 */
class ProbeLighting {
    private device: GraphicsDevice;

    private scene: SceneBuffers | null = null;

    private objects = new Map<Entity, LitObject>();

    private traceShader: Shader;

    private prefilterShader: Shader;

    /** A 1×1 texture bound where there's no distant map or sky, and as the materials' env atlas. */
    private blank: Texture;

    /** A one-layer probe atlas of zeros, for materials whose object hasn't been traced yet. */
    private blankAtlas: Texture;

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
                new BindStorageTextureFormat('probeAtlas', PIXELFORMAT_RGBA16F, TEXTUREDIMENSION_2D_ARRAY)
            ])
        });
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
        }
        for (const object of this.objects.values()) {
            object.tracedBounds = null;
            this.applyMaterials(object, !!this.scene);
        }
        this.app.renderNextFrame = true;
    }

    /**
     * Sets how the lighting's colours are expanded for lighting, tracing every object again when
     * it changes: a colour's brightest channel from `cutoff` up rises exponentially to `max` at 1.
     *
     * @param cutoff - Where the expansion starts, 0 to under 1. Default 0.8.
     * @param max - What a colour at 1 becomes; 1 or less expands nothing. Default 64.
     */
    setHighlights(cutoff = HIGHLIGHT_CUTOFF, max = HIGHLIGHT_MAX) {
        const rate = highlightRate(cutoff, max);
        if (cutoff === this.highlights.cutoff && rate === this.highlights.rate) return;
        this.highlights = { cutoff, rate };
        for (const object of this.objects.values()) object.tracedBounds = null;
        this.app.renderNextFrame = true;
    }

    /**
     * Lights an object from probes of its own.
     *
     * @param entity - The object: its render components' StandardMaterials are lit, and its world
     * bounds place the probes.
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
            trace: new Compute(this.device, this.traceShader, 'probe-trace'),
            prefilter: new Compute(this.device, this.prefilterShader, 'probe-prefilter'),
            probes: null,
            traced: null,
            atlas: null,
            dims: [0, 0, 0],
            tracedBounds: null
        };
        this.objects.set(entity, object);
        this.applyMaterials(object, !!this.scene);
        this.app.renderNextFrame = true;
    }

    /**
     * Stops lighting an object from its probes, releasing them.
     *
     * @param entity - The object.
     */
    remove(entity: Entity) {
        const object = this.objects.get(entity);
        if (!object) return;
        this.objects.delete(entity);
        this.applyMaterials(object, false);
        this.releaseObject(object);
    }

    /** Traces the objects that moved, or all when the sky changed; called before each render. */
    update() {
        const { scene } = this;
        if (!scene || this.objects.size === 0) return;
        const { app } = this;
        const sky = app.scene;
        if (
            sky.envAtlas !== this.sky.atlas ||
            !sky.skyboxRotation.equals(this.sky.rotation) ||
            sky.skyboxIntensity !== this.sky.intensity
        ) {
            this.sky.atlas = sky.envAtlas;
            this.sky.rotation.copy(sky.skyboxRotation);
            this.sky.intensity = sky.skyboxIntensity;
            for (const object of this.objects.values()) object.tracedBounds = null;
        }
        const tolerance = scene.voxelSize * 4;
        const dispatch: Compute[] = [];
        for (const object of this.objects.values()) {
            if (!worldBounds(object.entity, this.bounds)) continue;
            const traced = object.tracedBounds;
            if (
                traced &&
                traced.center.distance(this.bounds.center) <= tolerance &&
                traced.halfExtents.distance(this.bounds.halfExtents) <= tolerance
            ) {
                continue;
            }
            object.tracedBounds ??= new BoundingBox();
            object.tracedBounds.copy(this.bounds);
            this.trace(object, scene, dispatch);
        }
        if (dispatch.length) {
            this.device.computeDispatch(dispatch, 'probe-lighting');
            app.renderNextFrame = true;
        }
    }

    destroy() {
        for (const entity of [...this.objects.keys()]) this.remove(entity);
        this.releaseScene();
        this.traceShader.destroy();
        this.prefilterShader.destroy();
        this.blank.destroy();
        this.blankAtlas.destroy();
    }

    // Places an object's probes over its bounds and queues its trace and prefilter
    private trace(object: LitObject, scene: SceneBuffers, dispatch: Compute[]) {
        const { device } = this;
        const { center, halfExtents } = this.bounds;
        const extent = [halfExtents.x * 2, halfExtents.y * 2, halfExtents.z * 2];
        const dims = extent.map((e) =>
            e < PROBE_SPACING * 0.5 ? 1 : Math.min(MAX_PROBES_PER_AXIS, 1 + Math.ceil(e / PROBE_SPACING))
        ) as [number, number, number];
        const min = [center.x - halfExtents.x, center.y - halfExtents.y, center.z - halfExtents.z];
        const first = dims.map((n, a) => (n === 1 ? min[a] + extent[a] / 2 : min[a]));
        const step = dims.map((n, a) => (n === 1 ? 1 : extent[a] / (n - 1)));
        const count = dims[0] * dims[1] * dims[2];

        if (dims.some((n, a) => n !== object.dims[a])) {
            object.probes?.destroy();
            object.traced?.destroy();
            object.atlas?.destroy();
            object.dims = dims;
            object.probes = new StorageBuffer(device, count * 16, BUFFERUSAGE_COPY_DST);
            object.traced = new StorageBuffer(device, count * PROBE_TRACE_SIZE * PROBE_TRACE_SIZE * 16);
            object.atlas = new Texture(device, {
                name: 'probe-atlas',
                width: PROBE_ATLAS_WIDTH,
                height: PROBE_ATLAS_HEIGHT,
                arrayLength: count,
                format: PIXELFORMAT_RGBA16F,
                mipmaps: false,
                storage: true,
                minFilter: FILTER_LINEAR,
                magFilter: FILTER_LINEAR,
                addressU: ADDRESS_CLAMP_TO_EDGE,
                addressV: ADDRESS_CLAMP_TO_EDGE
            });
        }
        const positions = new Float32Array(count * 4);
        for (let z = 0, p = 0; z < dims[2]; z++) {
            for (let y = 0; y < dims[1]; y++) {
                for (let x = 0; x < dims[0]; x++, p += 4) {
                    positions[p] = first[0] + x * step[0];
                    positions[p + 1] = first[1] + y * step[1];
                    positions[p + 2] = first[2] + z * step[2];
                }
            }
        }
        object.probes!.write(0, positions, 0, positions.length);

        const { lighting } = scene;
        const blockSize = scene.voxelSize * 4;
        const { trace, prefilter } = object;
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
        trace.setParameter('probes', object.probes!);
        trace.setParameter('traced', object.traced!);
        trace.setParameter('distantMap', scene.distant ?? this.blank);
        trace.setParameter('skyAtlas', atlas ?? this.blank);
        trace.setupDispatch(Math.ceil(PROBE_TRACE_SIZE / 8), Math.ceil(PROBE_TRACE_SIZE / 8), count);

        prefilter.setParameter('numProbes', count);
        prefilter.setParameter('traced', object.traced!);
        prefilter.setParameter('probeAtlas', object.atlas!);
        prefilter.setupDispatch(Math.ceil(PROBE_ATLAS_WIDTH / 8), Math.ceil(PROBE_ATLAS_HEIGHT / 8), count);
        dispatch.push(trace, prefilter);

        for (const material of object.materials) {
            material.setParameter('probeAtlas', object.atlas!);
            material.setParameter('probeGridMin', first);
            material.setParameter('probeGridStep', step);
            material.setParameter('probeGridDims', dims);
        }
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
                material.setParameter('probeAtlas', object.atlas ?? this.blankAtlas);
            } else {
                chunks.delete('reflectionEnvPS');
                chunks.delete('ambientPS');
                material.envAtlas = null;
                material.useLighting = true;
            }
            material.update();
        }
    }

    private releaseObject(object: LitObject) {
        object.trace.destroy();
        object.prefilter.destroy();
        object.probes?.destroy();
        object.traced?.destroy();
        object.atlas?.destroy();
    }

    private releaseScene() {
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
