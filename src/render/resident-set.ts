// The resident set: which splats the engine's LOD and streaming have made resident this
// frame, and where each node's data sits. The engine keeps octree LOD, the budget, file
// streaming and the block allocator (one slot range per node); the stochastic renderer
// consumes its decisions and owns everything after them.
//
// Read through the engine's internal (@ignore) gsplat-unified classes until the engine has a
// public api for them (a `world:update` event). Every internal shape used is
// narrowed here to the members this file reads, so a change in the engine fails in one place.
//
// The engine's own splat rendering is switched off after the fact, through the same internals:
// the provider takes the engine's renderer over once it exists (its render prep returns false
// and its mesh instance is hidden, so it never builds its projector, sorter or cache), and the
// direct source stops the work buffer's copies and keeps its textures at 1x1. The engine then
// runs LOD, streaming and allocation and nothing else.
import { Vec3 } from 'playcanvas';
import type {
    AppBase,
    BoundingBox,
    CameraComponent,
    EventHandle,
    GraphicsDevice,
    GraphNode,
    Layer,
    Mat4,
    StorageBuffer,
    Texture
} from 'playcanvas';

type EngineFormat = {
    hash: number;
    getComputeInputDeclarations(startBinding: number): string;
    getReadCode(): string;
    getComputeBindFormats(): unknown[];
    streams: { name: string; format: number }[];
};

type EngineWorkBuffer = {
    device: GraphicsDevice;
    format: EngineFormat;
    textureSize: number;
    getTexture(name: string): Texture;
    // the copy passes: every changed node, and the colour-only sh refresh
    render: (...args: unknown[]) => void;
    renderColor: (...args: unknown[]) => void;
    // sizes the textures to the allocator's address space, growing the order buffer with them
    resize: (textureSize: number) => void;
    orderBuffer: StorageBuffer;
};

// a loaded splat file (sog, ply or compressed ply): its textures, format and decode constants
type EngineResource = {
    numSplats: number;
    format: EngineFormat;
    streams: { textures: Map<string, Texture> };
    textureDimensions: { x: number; y: number };
    parameters: Map<string, unknown>;
    configureMaterialDefines(defines: Map<string, string>): void;
    /** Whether the file's splats were trained with anti-aliasing (from the file, or the engine's override). */
    antiAlias: boolean;
    /**
     * The sog file's metadata (its format version; the v2 codebooks are 256 floats each), and the
     * file's textures by stream name, which it destroys when the engine unloads the file.
     */
    gsplatData?: { meta?: { version?: number; shN?: { codebook?: number[] } } };
    /** Sog resources: let each texture drop its cpu image source, at once if already uploaded. */
    releaseTextureSources?(): void;
    /** The materials the engine's work buffer copies the file with, which bind its textures once, when made. */
    workBufferRenderInfos: Map<string, { material: { setParameter(name: string, value: Texture): void } }>;
};

type EngineOctreeNode = {
    boundingSphere: { x: number; y: number; z: number; w: number };
};

type EngineSplatInfo = {
    resource: EngineResource;
    node: GraphNode;
    lodIndex: number;
    activeSplats: number;
    aabb: BoundingBox;
    intervals: number[];
    intervalOffsets: number[];
    intervalAllocIds: number[];
    intervalNodeIndices: number[];
    octreeNodes: EngineOctreeNode[] | null;
    allocId: number;
};

type EngineWorldState = {
    version: number;
    splats: EngineSplatInfo[];
    textureSize: number;
    totalActiveSplats: number;
    fullRebuild: boolean;
    needsUploadIds: Set<number>;
};

type EngineRenderer = {
    prepareRenderView: (...args: unknown[]) => boolean;
    meshInstance?: { visible: boolean } | null;
    // the hybrid renderer's gpu pipeline, created lazily by its render prep and its pick prep
    gpuSorter?: { destroy(): void } | null;
    projector?: { destroy(): void } | null;
    intervalCompaction?: {
        destroy(): void;
        /** The splats its frustum cull kept last time it ran, which its draw is sized by. */
        numSplatsBuffer?: StorageBuffer;
    } | null;
};

type EngineManager = {
    world: {
        currentState: EngineWorldState | undefined;
        workBuffer: EngineWorkBuffer;
        invalidate(opts: { workBuffer?: boolean }): void;
    };
    renderer: EngineRenderer;
};

type EngineDirector = {
    camerasMap: Map<unknown, { layersMap: Map<Layer, { gsplatManager: EngineManager | null }> }>;
};

/** One resident octree node (or a whole single-file resource): a contiguous splat range. */
type ResidentNode = {
    /** Index into {@link ResidentSet.files}. */
    fileIndex: number;
    /** Index into {@link ResidentSet.nodes} and the visibility bitmask. */
    nodeIndex: number;
    lodIndex: number;
    /** First splat of the range in the file's own textures. */
    sourceBase: number;
    count: number;
    /** First slot of the range in the engine's work buffer (its block allocator offset). */
    slotBase: number;
    allocId: number;
};

type ResidentFile = {
    fileIndex: number;
    /** The entity the file belongs to (its splat's). */
    node: GraphNode;
    lodIndex: number;
    nodes: ResidentNode[];
    modelMatrix: Mat4;
    resource: EngineResource;
};

type ResidentSet = {
    /** The engine world-state version this set was built from. */
    version: number;
    activeSplats: number;
    /** Work-buffer capacity in slots: `textureSize²`, the allocator's address space. */
    slotCapacity: number;
    fullRebuild: boolean;
    changedAllocIds: ReadonlySet<number>;
    files: ResidentFile[];
    nodes: ResidentNode[];
    /** World-space bounding sphere per node, 4 floats each (x, y, z, radius). */
    nodeSpheres: Float32Array;
};

type FrameCallback = (set: ResidentSet, changed: boolean, manager: EngineManager) => void;

const tmpVec = new Vec3();
const tmpVec2 = new Vec3();

/**
 * Hooks the engine's per-frame gsplat update for one camera and layer and exposes the resident
 * set. `frame:ready` fires inside `GSplatManager.update()` after `world.bake()` and after the
 * engine's own render prep (both in 2.22.4 and on main), so a listener sees the baked state of
 * the current frame and can replace that prep.
 */
class EngineResidentSetProvider {
    private app: AppBase;

    private camera: CameraComponent;

    private layer: Layer;

    private handles: EventHandle[] = [];

    private callbacks = new Set<FrameCallback>();

    private set: ResidentSet | null = null;

    // the engine renderers this provider has switched off, with their original prep function
    private takenOver = new Map<EngineRenderer, EngineRenderer['prepareRenderView']>();

    // while false the engine keeps rendering the splats itself (XR), and the hook stays quiet
    private active = true;

    constructor(app: AppBase, camera: CameraComponent, layer: Layer) {
        this.app = app;
        this.camera = camera;
        this.layer = layer;

        const system = app.systems.gsplat as unknown as {
            on(name: string, fn: (...args: unknown[]) => void): EventHandle;
        };

        // fires when a manager is created for a camera and layer, before its first update:
        // the earliest point to switch the engine's own renderer off, so it never allocates
        // its projector, sort and draw resources
        this.handles.push(
            system.on('material:created', (material: unknown, cam: unknown, lyr: unknown) => {
                if (cam === this.camera && lyr === this.layer && this.active) {
                    const manager = this.manager();
                    if (manager) this.takeOver(manager);
                }
            })
        );

        this.handles.push(
            system.on('frame:ready', (cam: unknown, lyr: unknown) => {
                if (cam !== this.camera || lyr !== this.layer || !this.active) return;
                const manager = this.manager();
                if (!manager) return;
                this.takeOver(manager);
                const state = manager.world.currentState;
                if (!state) return;
                // A file's entity can move without a new world state (an XR grab moves a single
                // file's, whose state never changes): the set's matrices and bounds follow it
                const changed =
                    !this.set ||
                    this.set.version !== state.version ||
                    state.splats.some(
                        (info, i) => !this.set.files[i]?.modelMatrix.equals(info.node.getWorldTransform())
                    );
                if (changed) {
                    this.set = buildResidentSet(state);
                }
                for (const cb of this.callbacks) {
                    cb(this.set!, changed, manager);
                }
            })
        );
    }

    /** The engine manager for this camera and layer, once the engine has created it. */
    manager(): EngineManager | null {
        const director = (this.app.renderer as unknown as { gsplatDirector?: EngineDirector | null }).gsplatDirector;
        // the director keys its cameras by the scene camera, not the component
        const cameraData = director?.camerasMap.get(this.camera.camera);
        return cameraData?.layersMap.get(this.layer)?.gsplatManager ?? null;
    }

    /** Hand the splats back to the engine's renderer (false), or take them over again (true). */
    setActive(value: boolean) {
        if (this.active === value) return;
        this.active = value;
        if (value) {
            const manager = this.manager();
            if (manager) this.takeOver(manager);
        } else {
            this.restore();
            // the direct source skipped the engine's copies while it drew, so the work buffer is
            // stale for whatever streamed in since; the engine's renderer needs it rebuilt in full
            this.manager()?.world.invalidate({ workBuffer: true });
        }
    }

    onFrame(cb: FrameCallback): () => void {
        this.callbacks.add(cb);
        return () => this.callbacks.delete(cb);
    }

    /**
     * Switch the engine's own splat rendering off for this manager: its render prep returns
     * false (so the hybrid renderer never builds its projector, sorter or cache) and its mesh
     * instance is hidden. The world (LOD, streaming, allocation, the work-buffer copy) keeps
     * running. Reversed by {@link restore}.
     */
    takeOver(manager: EngineManager) {
        const renderer = manager.renderer;
        if (!this.takenOver.has(renderer)) {
            this.takenOver.set(renderer, renderer.prepareRenderView);
            renderer.prepareRenderView = () => false;
        }
        if (renderer.meshInstance) renderer.meshInstance.visible = false;
        // The manager's first update runs its render prep before frame:ready fires, and
        // material:created fires before the layer data holds the manager, so the engine's
        // projector, sorter and compaction get allocated once (32 bytes a splat and more).
        // Release them; the engine recreates them lazily if it renders again (XR, restore)
        // or picks through its sorted path.
        for (const key of ['gpuSorter', 'projector', 'intervalCompaction'] as const) {
            const resource = renderer[key];
            if (resource) {
                resource.destroy();
                renderer[key] = null;
            }
        }
    }

    restore() {
        for (const [renderer, original] of this.takenOver) {
            renderer.prepareRenderView = original;
            if (renderer.meshInstance) renderer.meshInstance.visible = true;
        }
        this.takenOver.clear();
    }

    destroy() {
        this.restore();
        for (const handle of this.handles) handle.off();
        this.handles.length = 0;
        this.callbacks.clear();
        this.set = null;
    }
}

// Flatten the engine world state into files and nodes with world-space bounds.
const buildResidentSet = (state: EngineWorldState): ResidentSet => {
    const files: ResidentFile[] = [];
    const nodes: ResidentNode[] = [];
    const spheres: number[] = [];

    const pushNode = (node: ResidentNode, cx: number, cy: number, cz: number, radius: number) => {
        nodes.push(node);
        spheres.push(cx, cy, cz, radius);
    };

    state.splats.forEach((info, fileIndex) => {
        const modelMatrix = info.node.getWorldTransform().clone();
        const scale = modelMatrix.getScale(tmpVec2);
        const maxScale = Math.max(Math.abs(scale.x), Math.abs(scale.y), Math.abs(scale.z));
        const file: ResidentFile = {
            fileIndex,
            node: info.node,
            lodIndex: info.lodIndex,
            nodes: [],
            modelMatrix,
            resource: info.resource
        };
        const numIntervals = info.intervals.length / 2;

        if (numIntervals === 0) {
            // a single-file resource: one range covering it whole, bounded by its aabb
            const node: ResidentNode = {
                fileIndex,
                nodeIndex: nodes.length,
                lodIndex: info.lodIndex,
                sourceBase: 0,
                count: info.activeSplats,
                slotBase: info.intervalOffsets[0] ?? 0,
                allocId: info.allocId
            };
            modelMatrix.transformPoint(info.aabb.center, tmpVec);
            const he = info.aabb.halfExtents;
            pushNode(node, tmpVec.x, tmpVec.y, tmpVec.z, he.length() * maxScale);
            file.nodes.push(node);
        } else {
            for (let j = 0; j < numIntervals; j++) {
                const start = info.intervals[j * 2];
                const end = info.intervals[j * 2 + 1];
                const nodeIndex = info.intervalNodeIndices[j];
                const node: ResidentNode = {
                    fileIndex,
                    nodeIndex: nodes.length,
                    lodIndex: info.lodIndex,
                    sourceBase: start,
                    count: end - start,
                    slotBase: info.intervalOffsets[j] ?? 0,
                    allocId: info.intervalAllocIds[j]
                };
                const sphere = info.octreeNodes?.[nodeIndex]?.boundingSphere;
                if (sphere) {
                    tmpVec.set(sphere.x, sphere.y, sphere.z);
                    modelMatrix.transformPoint(tmpVec, tmpVec);
                    pushNode(node, tmpVec.x, tmpVec.y, tmpVec.z, sphere.w * maxScale);
                } else {
                    // no bounds: never culled
                    pushNode(node, 0, 0, 0, Infinity);
                }
                file.nodes.push(node);
            }
        }
        files.push(file);
    });

    return {
        version: state.version,
        activeSplats: state.totalActiveSplats,
        slotCapacity: state.textureSize * state.textureSize,
        fullRebuild: state.fullRebuild,
        changedAllocIds: state.needsUploadIds,
        files,
        nodes,
        nodeSpheres: new Float32Array(spheres)
    };
};

// TEMPORARY, until the engine reports these (an upstream PR, noted in docs/follow-up-plan.md):
// counts for the debug panel, read through the same internals. The splats in the files the
// engine has loaded for a resource (in use or cooling down), or a single file's own
const loadedSplats = (resource: unknown) => {
    const loaded = resource as {
        numSplats?: number;
        octree?: { fileResources: Map<number, { numSplats: number }> } | null;
    } | null;
    if (!loaded) return null;
    if (!loaded.octree) return loaded.numSplats ?? null;
    let count = 0;
    for (const file of loaded.octree.fileResources.values()) count += file.numSplats;
    return count;
};

// the splats the engine's own gpu-sorted renderer kept after its frustum cull the last time it
// drew for this camera and layer, or null where it has not (WebGL's cpu sort, or the stochastic
// renderer drawing instead)
const readEngineVisibleSplats = async (app: AppBase, camera: CameraComponent, layer: Layer) => {
    const director = (app.renderer as unknown as { gsplatDirector?: EngineDirector | null }).gsplatDirector;
    const manager = director?.camerasMap.get(camera.camera)?.layersMap.get(layer)?.gsplatManager;
    const buffer = manager?.renderer.intervalCompaction?.numSplatsBuffer;
    if (!buffer) return null;
    const data = new Uint32Array(1);
    await buffer.read(0, 4, data, true);
    return data[0];
};

export { EngineResidentSetProvider, loadedSplats, readEngineVisibleSplats };
export type { EngineManager, EngineResource, EngineWorkBuffer, ResidentFile, ResidentNode, ResidentSet };
