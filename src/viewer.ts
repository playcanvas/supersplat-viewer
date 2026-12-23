import {
    Asset,
    BoundingBox,
    CameraFrame,
    CLOUDTYPE_FLAT,
    CLOUDTYPE_NONE,
    CLOUDTYPE_VOLUMETRIC,
    Color,
    DynamicSkyEffect,
    FOG_EXP,
    FOG_NONE,
    Quat,
    RenderPassCompose,
    RenderTarget,
    Mat4,
    MiniStats,
    ShaderChunks,
    PIXELFORMAT_RGBA16F,
    PIXELFORMAT_RGBA32F,
    TONEMAP_LINEAR,
    TONEMAP_FILMIC,
    TONEMAP_HEJL,
    TONEMAP_ACES,
    TONEMAP_ACES2,
    TONEMAP_NEUTRAL,
    Vec3,
    GSPLAT_DEBUG_LOD,
    GSPLAT_DEBUG_NONE,
    GSPLAT_RENDERER_RASTER_CPU_SORT,
    GSPLAT_RENDERER_RASTER_GPU_SORT,
    LAYERID_SKYBOX
} from 'playcanvas';
import type { CameraComponent, Entity, GraphicsDevice, GSplatComponent, Layer, Texture } from 'playcanvas';

import { AnimationPlayer } from './animation/animation-player';
import { playedAnimations } from './animation/generate-tracks';
import { CameraFadeEffect, usesFade } from './camera-fade';
import { CameraManager, HANDOVER_DURATION, isWalkAllowed } from './camera-manager';
import type { Arrival, HomeCamera, LiveCamera } from './camera-manager';
import type { ViewPose } from './cameras/anim-controller';
import type { Camera } from './cameras/camera';
import { Capture } from './capture';
import type { CaptureResult } from './capture';
import type { Collision } from './collision';
import { loadVoxelCollision, MeshCollision, VoxelCollision } from './collision';
import { easeOut, nearlyEquals } from './core/math';
import { DebugPanel } from './debug';
import { fadeScale } from './effects/shaders';
import { FrameGate } from './frame-gate';
import { initFullscreen } from './fullscreen';
import { GaussianModifiers } from './gaussian-modifiers';
import type { SplatTransitionState } from './gaussian-modifiers';
import type { GsafPlayer } from './gsaf/gsaf-player';
import { TAP_EPSILON } from './input/shared';
import { InputController } from './input-controller';
import { blendLooks } from './look-blend';
import { MeshDebugOverlay } from './mesh-debug-overlay';
import { Meshes } from './meshes';
import { NavCursor } from './nav-cursor';
import { Picker } from './picker';
import type { ScenePicker } from './picker';
import { FrameDepthPicker } from './picker-frame-depth';
import { StochasticSplatRenderer } from './render/stochastic-splat-renderer';
import type { AssetResolver } from './scene/assets';
import { SceneGraph } from './scene/scene-graph';
import { shapeContains, shapeDistance } from './scene/volume-shape';
import type {
    Action,
    Annotation,
    Camera as SceneCamera,
    CameraPose,
    DynamicSkybox,
    ExperienceSettings,
    GsplatAsset,
    Look,
    MigrationInputs,
    PostEffects,
    SceneBounds,
    Skybox,
    SplatTransition,
    TrackTarget,
    Transition,
    Volume
} from './settings';
import { annotationCamera, elementName, isKeyed, isLocked } from './settings';
import { Sounds } from './sounds';
import type { CaptureOptions, Config, EditHidden, EventSource, Global, XrMode } from './types';
import { VoxelDebugOverlay } from './voxel-debug-overlay';
import { initXr } from './xr';

// `next` with each top-level section, and each element list, that equals `prev`'s swapped for
// `prev`'s object, so applySettings, which compares sections by reference, skips them
const keepUnchanged = (prev: ExperienceSettings, next: ExperienceSettings): ExperienceSettings => {
    const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
    const pick = <T extends object>(a: T | undefined, b: T): T => {
        const out = { ...b };
        for (const key of Object.keys(b) as (keyof T)[]) {
            if (a && same(a[key], b[key])) out[key] = a[key];
        }
        return out;
    };
    const result = pick(prev, next);
    if (next.elements && result.elements !== prev.elements) result.elements = pick(prev.elements, next.elements);
    return result;
};

// String.replace wrapper that warns when the source substring is missing, so
// shader chunk patches against the engine fail loudly instead of silently
// producing the original chunk.
const patchChunk = (source: string, search: string, replacement: string, name: string): string => {
    if (!source.includes(search)) {
        console.warn(
            `patchChunk: substring not found in '${name}', shader chunk patch may be out of sync with the engine.`
        );
    }
    return source.replace(search, replacement);
};

// The splat output transform with fog. Fog is applied in linear space, as the engine's own chunk
// does, but written out here rather than through the engine's `fogPS`: the stochastic renderer's
// compose runs this chunk in a fragment shader, where `fogPS` has no depth-taking `addFog`. The
// viewer only sets exponential fog (FOG_EXP), so that is the only kind handled. `depth` is the
// linear view depth
const fogDeclGlsl = `
#if FOG != NONE && !defined(GSPLAT_NO_FOG)
    #define SSE_FOG
    uniform vec3 fog_color;
    uniform float fog_density;
#endif
`;
const fogDeclWgsl = `
#if FOG != NONE && !defined(GSPLAT_NO_FOG)
    #define SSE_FOG
    uniform fog_color: vec3f;
    uniform fog_density: f32;
#endif
`;

// Under CameraFrame splats write gamma-space colour, which the frame's compose expects: decode,
// fog, re-encode
const gammaChunkGlsl = `
#include "decodePS"
${fogDeclGlsl}
vec3 prepareOutputFromGamma(vec3 gammaColor, float depth) {
    #ifdef SSE_FOG
        vec3 linear = mix(fog_color, decodeGamma(gammaColor), clamp(exp(-depth * fog_density), 0.0, 1.0));
        return pow(linear + 0.0000001, vec3(1.0 / 2.2));
    #else
        return gammaColor;
    #endif
}
`;

const gammaChunkWgsl = `
#include "decodePS"
${fogDeclWgsl}
fn prepareOutputFromGamma(gammaColor: vec3f, depth: f32) -> vec3f {
    #ifdef SSE_FOG
        let fogged = clamp(exp(-depth * uniform.fog_density), 0.0, 1.0);
        let linear = mix(uniform.fog_color, decodeGamma3(gammaColor), fogged);
        return pow(linear + vec3f(0.0000001), vec3f(1.0 / 2.2));
    #else
        return gammaColor;
    #endif
}
`;

// Without CameraFrame, with fog: the engine's own transform (decode, fog, tonemap, gamma), its fog
// written out as above
const fogChunkGlsl = `
#include "tonemappingPS"
#include "decodePS"
#include "gammaPS"
${fogDeclGlsl}
vec3 prepareOutputFromGamma(vec3 gammaColor, float depth) {
    vec3 color = decodeGamma(gammaColor);
    #ifdef SSE_FOG
        color = mix(fog_color, color, clamp(exp(-depth * fog_density), 0.0, 1.0));
    #endif
    #if TONEMAP != NONE && !defined(GSPLAT_NO_TONEMAP)
        color = toneMap(color);
    #endif
    return gammaCorrectOutput(color);
}
`;

const fogChunkWgsl = `
#include "tonemappingPS"
#include "decodePS"
#include "gammaPS"
${fogDeclWgsl}
fn prepareOutputFromGamma(gammaColor: vec3f, depth: f32) -> vec3f {
    var color = decodeGamma3(gammaColor);
    #ifdef SSE_FOG
        color = mix(uniform.fog_color, color, clamp(exp(-depth * uniform.fog_density), 0.0, 1.0));
    #endif
    #if TONEMAP != NONE && !defined(GSPLAT_NO_TONEMAP)
        color = toneMap(color);
    #endif
    return gammaCorrectOutput(color);
}
`;

// Skybox contrast, for both skybox types: a power curve about linear mid grey, applied before
// tonemapping. The engine has no contrast for either sky, so the viewer patches their chunks
const SKY_CONTRAST_UNIFORM = 'sse_skyContrast';
const skyContrastGlsl = `
uniform float ${SKY_CONTRAST_UNIFORM};
vec3 sseSkyContrast(vec3 c) {
    return pow(max(c, vec3(0.0)) / 0.18, vec3(${SKY_CONTRAST_UNIFORM})) * 0.18;
}
`;
const skyContrastWgsl = `
uniform ${SKY_CONTRAST_UNIFORM}: f32;
fn sseSkyContrast(c: vec3f) -> vec3f {
    return pow(max(c, vec3f(0.0)) / 0.18, vec3f(uniform.${SKY_CONTRAST_UNIFORM})) * 0.18;
}
`;

// The sun's position for a time of day, along a fixed arc: rising due east at 6, highest
// (60 degrees) due south at 12, setting due west at 18, and as far below the horizon at midnight
const sunPosition = (timeOfDay: number) => ({
    azimuth: (timeOfDay / 24) * 360 - 180,
    elevation: 60 * Math.sin(((timeOfDay - 6) / 12) * Math.PI)
});

const cloudTypes: Record<NonNullable<DynamicSkybox['clouds']>, string> = {
    none: CLOUDTYPE_NONE,
    flat: CLOUDTYPE_FLAT,
    volumetric: CLOUDTYPE_VOLUMETRIC
};

// Skybox values an animation or a `set` writes, held over the authored ones
type SkyValues = Partial<Record<'timeOfDay' | 'cloudCoverage' | 'rotation' | 'brightness' | 'contrast', number>>;

// The skybox values a document leaves out, as applySkyValues shows them
const SKY_DEFAULTS: Required<SkyValues> = {
    timeOfDay: 12,
    cloudCoverage: 0.45,
    rotation: 0,
    brightness: 1,
    contrast: 1
};

// The actions the viewer knows; others are ignored, so new ones are additive
const KNOWN_ACTIONS = new Set([
    'playAnimation',
    'stopAnimation',
    'playSound',
    'stopSound',
    'set',
    'setCamera',
    'selectAnnotation',
    'openScene',
    'custom'
]);

// How deep events' actions may set off further events, against a loop of them (two annotations
// selecting each other)
const MAX_EVENT_DEPTH = 8;

const inverse = new Mat4();
const local = new Vec3();
const gradient = new Vec3();

const rendererTable: Record<Config['renderer'], number> = {
    webgl: GSPLAT_RENDERER_RASTER_CPU_SORT,
    webgpu: GSPLAT_RENDERER_RASTER_GPU_SORT
};

type GSplatOctreeResourceLike = {
    octree?: {
        lodLevels: number;
    } | null;
};

/** A splat loaded for one element: its entity, its sequence if animated, and how to let it go. */
type SplatLoad = {
    entity: Entity;
    sequence: GsafPlayer | null;
    /** Destroys the entity, and frees the file's data once no splat shows it. */
    release: () => void;
};

/** Loads a splat asset for one element; progress is 0 to 100. */
type SplatLoader = (asset: GsplatAsset, onProgress: (progress: number) => void) => Promise<SplatLoad>;

/** Where collision comes from: a file's url, and whether it's a mesh (else voxels). */
type CollisionSource = { url: string; mesh: boolean };

// a collision source as a string, the same for the same file; null for none
const sourceKey = (source: CollisionSource | null) => (source ? `${source.mesh ? 'mesh' : 'voxel'} ${source.url}` : null);

// One element's splat: which asset it shows, its load, and the load once it has landed
type SplatSlot = {
    key: string;
    load: Promise<SplatLoad | null>;
    loaded: SplatLoad | null;
    progress: number;
    released: boolean;
};

const box = new BoundingBox();

/** How a splat appears and disappears when its element gives no transition. */
const DEFAULT_SPLAT_TRANSITION: SplatTransition = { type: 'fade', duration: 0.5 };

/**
 * A splat's visibility as an animation, a `set` or an edit last switched it: on or off, how far
 * its transition showed it then (0 to 1), and seconds since. `clocked` when the frame clock runs it
 * on (a `set` or an edit), not a track's time.
 */
type Visibility = { on: boolean; from: number; since: number; clocked: boolean };

const tonemapTable: Record<string, number> = {
    linear: TONEMAP_LINEAR,
    filmic: TONEMAP_FILMIC,
    hejl: TONEMAP_HEJL,
    aces: TONEMAP_ACES,
    aces2: TONEMAP_ACES2,
    neutral: TONEMAP_NEUTRAL
};

const applyPostEffectSettings = (cameraFrame: CameraFrame, settings: PostEffects) => {
    if (settings.sharpness.enabled) {
        cameraFrame.rendering.sharpness = settings.sharpness.amount;
    } else {
        cameraFrame.rendering.sharpness = 0;
    }

    const { bloom } = cameraFrame;
    if (settings.bloom.enabled) {
        bloom.intensity = settings.bloom.intensity;
        bloom.blurLevel = settings.bloom.blurLevel;
    } else {
        bloom.intensity = 0;
    }

    const { grading } = cameraFrame;
    if (settings.grading.enabled) {
        grading.enabled = true;
        grading.brightness = settings.grading.brightness;
        grading.contrast = settings.grading.contrast;
        grading.saturation = settings.grading.saturation;
        grading.tint = new Color().fromArray(settings.grading.tint);
    } else {
        grading.enabled = false;
    }

    const { vignette } = cameraFrame;
    if (settings.vignette.enabled) {
        vignette.intensity = settings.vignette.intensity;
        vignette.inner = settings.vignette.inner;
        vignette.outer = settings.vignette.outer;
        vignette.curvature = settings.vignette.curvature;
    } else {
        vignette.intensity = 0;
    }

    const { fringing } = cameraFrame;
    if (settings.fringing.enabled) {
        fringing.intensity = settings.fringing.intensity;
    } else {
        fringing.intensity = 0;
    }
};

const anyPostEffectEnabled = (settings: PostEffects): boolean => {
    return (
        (settings.sharpness.enabled && settings.sharpness.amount > 0) ||
        (settings.bloom.enabled && settings.bloom.intensity > 0) ||
        settings.grading.enabled ||
        (settings.vignette.enabled && settings.vignette.intensity > 0) ||
        (settings.fringing.enabled && settings.fringing.intensity > 0)
    );
};

const vec = new Vec3();

// How long an authoring tool's view glides to a view it is given, seconds
const EDIT_GLIDE_SECONDS = 0.5;

// post effects with every effect off, for the nofx flag when the dynamic sky still needs a frame
const disabledPostEffects: PostEffects = {
    sharpness: { enabled: false, amount: 0 },
    bloom: { enabled: false, intensity: 0, blurLevel: 0 },
    grading: { enabled: false, brightness: 1, contrast: 1, saturation: 1, tint: [1, 1, 1] },
    vignette: { enabled: false, intensity: 0, inner: 0, outer: 1, curvature: 1 },
    fringing: { enabled: false, intensity: 0 }
};

// the skybox wait before any skybox has been asked for
const initialSkyboxReady: Promise<void> = Promise.resolve();

// When post effects are on, the final compose blit must not convert linear to gamma, which
// the engine decides from `isColorBufferSrgb` on its target as the frame is built. The target
// (the backbuffer, or a capture's) is not ours to flag, so while the compose sets up its target
// reads as sRGB — only then: what draws after the compose (an authoring tool's widgets) sees
// the target as it is, and gamma-corrects. Keyed by device rather than closed over one, so
// several viewers on a page (with and without post effects) each get the right answer. Restored
// when no device needs it.
const origIsColorBufferSrgb = RenderTarget.prototype.isColorBufferSrgb;
const origComposeFrameUpdate = RenderPassCompose.prototype.frameUpdate;
const srgbBackBufferDevices = new Set<GraphicsDevice>();
let composing: GraphicsDevice | null = null;

const patchedIsColorBufferSrgb = function (this: RenderTarget, index: number) {
    return composing === this.device || origIsColorBufferSrgb.call(this, index);
};

const patchedComposeFrameUpdate = function (this: RenderPassCompose) {
    composing = srgbBackBufferDevices.has(this.device) ? this.device : null;
    try {
        origComposeFrameUpdate.call(this);
    } finally {
        composing = null;
    }
};

const setBackBufferSrgb = (device: GraphicsDevice, enabled: boolean) => {
    if (enabled) {
        srgbBackBufferDevices.add(device);
    } else {
        srgbBackBufferDevices.delete(device);
    }
    const patched = srgbBackBufferDevices.size > 0;
    RenderTarget.prototype.isColorBufferSrgb = patched ? patchedIsColorBufferSrgb : origIsColorBufferSrgb;
    RenderPassCompose.prototype.frameUpdate = patched ? patchedComposeFrameUpdate : origComposeFrameUpdate;
};

class Viewer {
    global: Global;

    cameraFrame: CameraFrame;

    /** The input moving the camera: the visitor's, or while an authoring tool edits, its view's. */
    inputController: InputController | null = null;

    cameraManager: CameraManager;

    /**
     * Whether an authoring tool is editing the scene ({@link setMode}): the view orbits and flies
     * freely, nothing plays, and the experience's cameras and the visitor's clicks and keys are off.
     */
    private editing = false;

    /**
     * The editing view, world space: where it was left on playing, or a tool placed it before the
     * scene loaded; editing goes back to it. With the mode it was in.
     */
    private editView: { position: Vec3; target: Vec3; fov: number } | null = null;

    private editMode: 'orbit' | 'fly' = 'orbit';

    /** A radius about the scene's center that the editing view's clipping planes keep in view. */
    private editReach = 0;

    /** Collision data, once attached; the visitor's input takes it when it is created. */
    private collision: Collision | null = null;

    /** A host's collision in place of the document's at startup (the bootstrap's url). */
    private collisionOverride: CollisionSource | null;

    /** The document's collision at startup, which the override stands in for while it's the same. */
    private startCollision: CollisionSource | null = null;

    /** The collision loaded or loading, as `sourceKey` gives it, or null for none. */
    private collisionKey: string | null = null;

    /** Collision loaded before the scene could take it, attached once it can. */
    private collisionReady: Collision | null = null;

    /** Attaches collision data, once the scene is ready for it. */
    private attachCollision: ((collision: Collision) => void) | null = null;

    /** Undoes the listeners an attached collision added. */
    private collisionOff: (() => void)[] = [];

    picker: ScenePicker;

    voxelOverlay: VoxelDebugOverlay | null = null;

    meshOverlay: MeshDebugOverlay | null = null;

    navCursor: NavCursor | null = null;

    debugPanel: DebugPanel | null = null;

    /** The opt-in stochastic renderer (WebGPU only); null when the engine's sorted renderer draws. */
    splatRenderer: StochasticSplatRenderer | null = null;

    /** Holds the continuous on-demand renders while the gpu is behind (frame-gate.ts). */
    frameGate: FrameGate;

    /**
     * The engine's MiniStats panel once first shown (`?ministats` or the debug panel), else null.
     * Hiding disables it rather than destroying it.
     */
    miniStats: MiniStats | null = null;

    /** Set once {@link destroy} has run. Load continuations check it and bail. */
    destroyed = false;

    /** The document's nodes as entities; elements attach to them. */
    graph: SceneGraph;

    /** Plays the document's animations. */
    player: AnimationPlayer;

    /** The settings last applied. */
    settings: ExperienceSettings;

    /**
     * The first animated splat sequence loaded, for seeking and resetting; else null. Each splat's
     * `time` track drives its own.
     */
    private sequence: GsafPlayer | null = null;

    /** Each splat element's splat, by index into `elements.splat`. */
    private splats: SplatSlot[] = [];

    /** Loads a splat for an element. */
    private loadSplat: SplatLoader;

    /** Whether the splats the document started with have all loaded or failed. */
    private splatsLanded = false;

    /** Applies the quality settings to every splat, once the scene is revealed. */
    private applyPerfSettings: (() => void) | null = null;

    /** Every splat's bounds together, world space. */
    private sceneBound = new BoundingBox();

    /** The dynamic sky, made the first time a document asks for it. */
    private sky: DynamicSkyEffect | null = null;

    /** Skybox textures by resolved url, so switching back and forth loads each once. */
    private skyboxTextures = new Map<string, Promise<Texture | null>>();

    /** The url of the image skybox shown, so a late load for another can be ignored. */
    private skyboxUrl: string | null = null;

    /** Skybox values animations write over the authored ones. */
    private animatedSky: SkyValues = {};

    /** A fog distance an animation writes over the authored one. */
    private animatedFogDistance: number | null = null;

    /** Each camera's fade an animation writes (0 clear, 1 black); a camera with none is clear. */
    private animatedFade = new Map<number, number>();

    // each camera's field of view as an animation or a `set` wrote it
    private animatedFov = new Map<number, number>();

    /** Each splat's visibility as last switched, over its element's. */
    private visibility = new Map<number, Visibility>();

    /** The volumes the viewer camera is inside, for their `enter` and `exit` events. */
    private volumesInside = new Set<number>();

    /** How deep events' actions are running within each other. */
    private eventDepth = 0;

    /** Draws the fade of the camera the view is through. */
    /** The camera fade, made the first time a document fades a camera. */
    private fade: CameraFadeEffect | null = null;

    /** Whether the document fades a camera, so the frame has CameraFrame for it. */
    private fades = false;

    /** Draws each splat's transition, and the effects in volumes. */
    private modifiers: GaussianModifiers;

    /** Plays the document's sounds. */
    sounds: Sounds;

    /** Draws the document's meshes. */
    meshes: Meshes;

    /** Resolves once the first image skybox has loaded or failed; the reveal waits for it. */
    private skyboxReady: Promise<void> = initialSkyboxReady;

    /** Maps document asset urls onto loadable urls. */
    private resolveAsset: AssetResolver;

    /** Re-migrates a v2 document once an animated sequence's duration is known. */
    private remigrate: ((inputs: Pick<MigrationInputs, 'gsafDuration' | 'bounds'>) => ExperienceSettings) | null;

    /** The union of the splats' bounds in world space, once they have loaded. A new object when it changes. */
    sceneBounds: SceneBounds | null = null;

    private disposers: (() => void)[] = [];

    private fullscreen: ReturnType<typeof initFullscreen>;

    private xr: ReturnType<typeof initXr>;

    private capture: Capture | null = null;

    // captures are serialised: they share the viewer camera, so concurrent ones would
    // interleave the redirect/restore and could leave it mis-targeted
    private captureQueue: Promise<unknown> = Promise.resolve();

    // Resolves once the first complete frame has rendered, and rejects if the viewer is
    // destroyed before that — the frame event it waits on is gone by then, so a capture
    // waiting here would never settle. One shared promise, so its waiters are released when it
    // settles either way.
    private ready: Promise<void>;

    private failReady!: (reason: Error) => void;

    // Abort signals for frame waits and captures in flight. A capture's later waits are inside the engine,
    // so they are raced against one of these rather than handled individually — and each is
    // removed as its capture settles, since a signal that outlived it would keep the race, and
    // with it the captured image, reachable until the viewer went away.
    private abortHandlers = new Set<(reason: Error) => void>();

    origChunks: {
        glsl: {
            gsplatOutputVS: string;
            skyboxPS: string;
        };
        wgsl: {
            gsplatOutputVS: string;
            skyboxPS: string;
        };
    };

    constructor(
        global: Global,
        resolveAsset: AssetResolver,
        loadSplat: SplatLoader,
        collisionOverride: CollisionSource | null,
        remigrate: ((inputs: Pick<MigrationInputs, 'gsafDuration' | 'bounds'>) => ExperienceSettings) | null = null
    ) {
        this.global = global;
        this.resolveAsset = resolveAsset;
        this.loadSplat = loadSplat;
        this.remigrate = remigrate;
        this.collisionOverride = collisionOverride;

        const { app, config, events, state, camera, renderer } = global;
        const { graphicsDevice } = app;

        this.fullscreen = initFullscreen(global);
        this.xr = initXr(global);

        this.ready = new Promise((resolve, reject) => {
            events.once('firstFrame', () => resolve());
            this.failReady = reject;
        });
        // destroying a viewer that never captured anything must not report an unhandled rejection
        this.ready.catch(() => {
            // intentionally ignored
        });

        // render skybox as plain equirect
        const glsl = ShaderChunks.get(graphicsDevice, 'glsl');
        glsl.set('skyboxPS', patchChunk(glsl.get('skyboxPS'), 'mapRoughnessUv(uv, mipLevel)', 'uv', 'glsl skyboxPS'));

        const wgsl = ShaderChunks.get(graphicsDevice, 'wgsl');
        wgsl.set(
            'skyboxPS',
            patchChunk(wgsl.get('skyboxPS'), 'mapRoughnessUv(uv, uniform.mipLevel)', 'uv', 'wgsl skyboxPS')
        );

        // skybox contrast (background.skybox.contrast), 1 until a document says otherwise
        glsl.set(
            'skyboxPS',
            skyContrastGlsl +
                patchChunk(
                    glsl.get('skyboxPS'),
                    'processEnvironment(linear)',
                    'processEnvironment(sseSkyContrast(linear))',
                    'glsl skyboxPS contrast'
                )
        );
        wgsl.set(
            'skyboxPS',
            skyContrastWgsl +
                patchChunk(
                    wgsl.get('skyboxPS'),
                    'processEnvironment(linear)',
                    'processEnvironment(sseSkyContrast(linear))',
                    'wgsl skyboxPS contrast'
                )
        );
        graphicsDevice.scope.resolve(SKY_CONTRAST_UNIFORM).setValue(1);

        this.origChunks = {
            glsl: {
                gsplatOutputVS: glsl.get('gsplatOutputVS'),
                skyboxPS: glsl.get('skyboxPS')
            },
            wgsl: {
                gsplatOutputVS: wgsl.get('gsplatOutputVS'),
                skyboxPS: wgsl.get('skyboxPS')
            }
        };

        // Render every frame while the scene loads, then switch to on-demand rendering once the
        // first complete frame is ready (autoRender is disabled in the frame:ready handler below).
        // Loading progress and the ready transition are both reported via frame:ready, which only
        // fires when a frame is rendered — so we must render continuously through loading. After
        // that, rendering is driven on demand by frame:request and camera-change detection. This
        // mirrors the engine's simple-on-demand gsplat example.
        app.autoRender = true;

        // created before the stochastic renderer, so its frame end counts a rendered frame before
        // the renderer asks for the next
        this.frameGate = new FrameGate(app, config.framesInFlight);
        this.onDestroy(() => this.frameGate.destroy());
        // for development pages, as splatRenderer:ready
        events.once('firstFrame', () => events.fire('frameGate:ready', this.frameGate));

        // the scene graph and the animations, then the settings, through the path live edits take
        this.graph = new SceneGraph(app);
        this.onDestroy(() => this.graph.destroy());
        this.modifiers = new GaussianModifiers(
            app,
            () =>
                this.splats.flatMap((slot, index): [number, GSplatComponent][] =>
                    slot.loaded?.entity.gsplat ? [[index, slot.loaded.entity.gsplat]] : []
                ),
            (node) => this.graph.entity(node),
            global.camera,
            (node) => this.settings?.nodes[node]
        );
        this.onDestroy(() => this.modifiers.destroy());
        this.modifiers.onChange = () => this.splatRenderer?.markChanged();
        this.sounds = new Sounds(resolveAsset, this.graph, global.camera);
        this.onDestroy(() => this.sounds.destroy());
        this.meshes = new Meshes(app, resolveAsset, this.graph);
        this.onDestroy(() => this.meshes.destroy());
        this.player = new AnimationPlayer(
            (target, name, value) => this.writeValue(target, name, value),
            (target, name) => this.readValue(target, name)
        );
        this.player.onEnd = (index) => {
            if (index === state.timelineAnimation) state.animationPaused = true;
            this.fireEvent({ animation: index }, 'end', this.settings.animations?.[index]?.on?.end);
        };
        this.player.onMarker = (index, marker) => {
            const actions = this.settings.animations?.[index]?.markers?.[marker]?.actions;
            this.fireEvent({ animation: index, marker }, 'marker', actions);
        };
        this.applySettings(global.settings, true);

        // what a tool hides while editing waits for the scene to load
        const loadedChanged = events.on('loaded:changed', () => this.applyEditHidden());
        this.onDestroy(() => loadedChanged.off());

        // annotations' events, whoever selects them: the visitor, an action or the host
        const annotationChanged = events.on(
            'selectedAnnotation:changed',
            (value: number | null, prev: number | null) => {
                const annotations = this.settings.elements?.annotation ?? [];
                if (prev !== null) this.fireEvent({ annotation: prev }, 'deselect', annotations[prev]?.on?.deselect);
                if (value !== null) this.fireEvent({ annotation: value }, 'select', annotations[value]?.on?.select);
            }
        );
        this.onDestroy(() => annotationChanged.off());

        // a click on the canvas, not the end of a drag, for the volumes its pick point lands in
        const canvas = app.graphicsDevice.canvas as HTMLCanvasElement;
        let pressMovement = 0;
        const onPointerDown = () => {
            pressMovement = 0;
        };
        const onPointerMove = (event: PointerEvent) => {
            if (event.buttons) pressMovement += Math.abs(event.movementX) + Math.abs(event.movementY);
        };
        const onClick = (event: MouseEvent) => {
            const dragged = pressMovement >= TAP_EPSILON;
            pressMovement = 0;
            if (dragged) return;
            // with the pointer locked, clicks aim at the centre of the view
            const locked = document.pointerLockElement === canvas;
            this.clickVolumes(
                locked ? 0.5 : event.offsetX / canvas.clientWidth,
                locked ? 0.5 : event.offsetY / canvas.clientHeight
            );
        };
        canvas.addEventListener('pointerdown', onPointerDown);
        canvas.addEventListener('pointermove', onPointerMove);
        canvas.addEventListener('click', onClick);
        this.onDestroy(() => {
            canvas.removeEventListener('pointerdown', onPointerDown);
            canvas.removeEventListener('pointermove', onPointerMove);
            canvas.removeEventListener('click', onClick);
        });

        // The stochastic renderer, when the quality module says so (the Stochastic setting, or the
        // flag). Created before the first frame so it can switch the engine's own splat renderer
        // off as soon as the engine creates it, and switched in and out in place when the setting
        // changes. An instance that never wants it never constructs it, and the sorted path is
        // untouched.
        this.syncSplatRenderer();
        // announced on the first frame rather than here: createViewer resolves after this
        // constructor, so a page can only subscribe once loading is under way
        events.once('firstFrame', () => events.fire('splatRenderer:ready', this.splatRenderer));
        // Performance Mode, or the debug controls' renderer and mode
        const stochasticChanged = ['performanceMode:changed', 'debugMode:changed'].map((name) =>
            events.on(name, () => {
                if (!this.destroyed) this.syncSplatRenderer();
            })
        );
        this.onDestroy(() => stochasticChanged.forEach((handle) => handle.off()));

        // reconfigure camera when entering/exiting XR. The stochastic renderer draws the session
        // too, one view per eye on WebGPU. Follows xrMode rather than app.xr.active, which still
        // reports the session while its 'end' handlers run
        const xrModeChanged = events.on('xrMode:changed', () => {
            if (this.destroyed) return;
            this.configureCamera(this.settings);
        });
        this.onDestroy(() => xrModeChanged.off());

        // debug ministats, from the flag at start and the debug panel's toggle after
        this.setMiniStats(config.ministats);
        this.onDestroy(() => {
            this.miniStats?.destroy();
            this.miniStats = null;
        });

        const prevProj = new Mat4();
        const prevWorld = new Mat4();
        const { sceneBound } = this;

        // track the camera state and trigger a render when it changes
        app.on('framerender', () => {
            const world = camera.getWorldTransform();
            const proj = camera.camera.projectionMatrix;

            if (!app.renderNextFrame) {
                if (
                    this.miniStats?.enabled ||
                    !nearlyEquals(world.data, prevWorld.data) ||
                    !nearlyEquals(proj.data, prevProj.data)
                ) {
                    this.frameGate.request();
                }
            }

            if (app.renderNextFrame) {
                prevWorld.copy(world);
                prevProj.copy(proj);
            }
        });

        // `reach` widens the clipping planes to a radius about the scene's center, for an editor's
        // widgets around the scene
        const applyCamera = (camera: Camera, reach = 0) => {
            const cameraEntity = global.camera;

            cameraEntity.setPosition(camera.position);
            cameraEntity.setEulerAngles(camera.angles);
            if (camera.roll !== 0) cameraEntity.rotateLocal(0, 0, camera.roll);
            cameraEntity.camera.fov = camera.fov;

            cameraEntity.camera.horizontalFov = graphicsDevice.width > graphicsDevice.height;

            // fit clipping planes to bounding box
            const boundRadius = Math.max(sceneBound.halfExtents.length(), reach);

            // calculate the forward distance between the camera to the bound center
            vec.sub2(sceneBound.center, camera.position);
            const dist = vec.dot(cameraEntity.forward);

            const far = Math.max(dist + boundRadius, 1e-2);
            // the near plane's floor is capped at the orbit's closest zoom: a few stray splats far
            // outside a scene stretch its bound, and a floor of far / 16k would then cull the
            // streamed nodes just in front of the camera, and flatten the stochastic renderer's
            // depths there
            const near = Math.max(dist - boundRadius, Math.min(far / (1024 * 16), 0.01));

            cameraEntity.camera.farClip = far;
            cameraEntity.camera.nearClip = Math.min(1.0, near);
        };

        // handle application update
        app.on('update', (deltaTime) => {
            // animations run on the timeline's clock, in every camera mode and in XR. A frame is
            // needed whenever one advances
            if (this.player.update(deltaTime)) {
                app.renderNextFrame = true;
            }
            this.advanceVisibility(deltaTime);
            if (state.timelineAnimation !== null) {
                state.animationTime = this.player.time(state.timelineAnimation);
            }

            // in xr mode we leave the camera alone
            if (app.xr.active) {
                return;
            }

            if (this.inputController && this.cameraManager) {
                if (!this.editing) this.advanceArrival(deltaTime);

                // update inputs
                this.inputController.update(deltaTime, this.cameraManager.camera.distance);

                // update cameras
                this.cameraManager.update(deltaTime, this.inputController.frame);

                // apply to the camera entity
                applyCamera(this.cameraManager.camera, this.editing ? this.editReach : 0);
            }
        });

        // the viewer camera entering and leaving volumes, and hearing the sounds, once it is placed
        // for the frame
        app.on('update', () => {
            this.updateVolumes();
            this.sounds.update();
        });

        // Render voxel debug overlay; the frame takes the look and fade of the camera the view is
        // through
        app.on('prerender', () => {
            this.voxelOverlay?.update();
            if (this.fade?.set(this.fadeShown())) app.renderNextFrame = true;
            const look = this.lookShown();
            if (look !== this.appliedLook) {
                this.applyLook(look);
                app.renderNextFrame = true;
            }
        });

        // update state on first frame
        events.on('firstFrame', () => {
            // start.animations start together; the vr flag's prompt waits over a still camera, and
            // nothing plays while an authoring tool edits
            if (!(config.noanim || config.vr || this.editing)) {
                for (const index of this.startAnimations()) this.player.play(index);
                this.syncTimeline();
            }
            // the sounds start as the experience does; editing, none plays
            this.sounds.setPlaying(!this.editing);
            state.loaded = true;
            // the host's annotation is selected from the start, its `select` firing
            if (!this.editing) this.selectStart();

            // the window.* hooks below are the standalone document's api for the thumbnail
            // pipeline and console debugging; an embedded instance keeps them off, since two
            // viewers would overwrite each other's
            if (!config.exposeGlobals) return;

            window.scrubTo = async (time: number) => {
                const landed = this.seekTo(time);
                state.animationPaused = true;
                await this.untilDestroyed(landed);
                let onFrame!: () => void;
                const rendered = new Promise<void>((resolve) => {
                    onFrame = resolve;
                    app.once('frameend', onFrame);
                });
                try {
                    await this.untilDestroyed(rendered);
                } finally {
                    app.off('frameend', onFrame);
                }
            };

            window.animationDuration = state.animationDuration;

            // expose the app for console-driven debugging (e.g. scene.gsplat tuning)
            window.app = app;

            // capture hook for the thumbnail pipeline
            window.captureFrame = (options) => this.captureFrame(options);
        });

        const { gsplat } = app.scene;

        // Scene-level gsplat params. Set before any load resolves: streaming starts on the first
        // frame after the gsplat component is created, and lodUpdateAngle / lodBehindPenalty shape
        // which nodes that first pass pulls in.

        // these two allow LOD behind camera to drop, saves lots of splats
        gsplat.lodUpdateAngle = global.quality.lodUpdateAngle;
        gsplat.lodBehindPenalty = global.quality.lodBehindPenalty;
        gsplat.minContribution = 1;
        gsplat.alphaClip = 1 / 255;
        gsplat.antiAlias = config.aa;

        // same performance, but rotating on slow devices does not give us unsorted splats on sides
        gsplat.radialSorting = true;

        // apply before streaming starts: this bakes into the work-buffer copies as
        // persistent per-splat data, so the first loaded splats must already carry
        // it (later changes only apply on a full rebuild)
        gsplat.debug = config.colorize ? GSPLAT_DEBUG_LOD : GSPLAT_DEBUG_NONE;

        // Each splat clamps itself to its coarsest LOD as it loads (`splatLoaded`), not after the
        // Promise.all below: waiting on skybox/collision there would let a full-detail burst queue
        // up and block the reveal until it has all downloaded.
        // The chains below are started and never awaited, so each needs a rejection handler or
        // a failed load is reported as unhandled. Nothing is logged here: the splat loads log
        // their own failures and resolve to null, the skybox and collision loads resolve to null
        // on failure, and a destroy mid-load rejects deliberately.
        const ignoreLoadFailure = () => {
            // intentionally ignored
        };

        // The splats the document starts with, which the reveal waits for
        const initialLoads = this.splats.map((slot) => slot.load);

        // Loading progress has to start reporting as soon as the splat data starts streaming,
        // which is well before the reveal. The reveal is wired up in the `Promise.all` below, so
        // it also waits on the skybox and the collision data — and a collision download can take
        // far longer than the splats themselves (ten seconds against under six, on a 4G trace of
        // a real scene), leaving the bar frozen at 0% for the whole wait. Chaining off the first
        // splat to land lets the bar track the loads it can measure, from the moment they begin.
        // The reveal below stops it and puts the bar at 100.
        let stopProgress: (() => void) | undefined;
        const startStreamingProgress = () => {
            if (this.destroyed || stopProgress) return;

            const eventHandler = app.systems.gsplat;

            // `loading` counts the node files the streamer has requested and not yet made
            // resident. Before the reveal the LOD range is clamped to the coarsest level, so this
            // is a single wave and completed / (completed + in-flight) tracks it directly. A drop
            // in the count is work that finished, or was cancelled, which this cannot tell apart
            // and counts as done. Clamped monotone and capped below 100 so only the reveal fills
            // the bar. See docs/streaming-progress.md for the engine signal that would replace it.
            let prevLoading = 0;
            let completed = 0;
            const progressHandler = (camera: CameraComponent, layer: Layer, ready: boolean, loading: number) => {
                completed += Math.max(0, prevLoading - loading);
                prevLoading = loading;

                const total = completed + loading;
                if (total > 0) {
                    state.progress = Math.max(state.progress, Math.min(99, Math.trunc((completed / total) * 100)));
                }
            };

            eventHandler.on('frame:ready', progressHandler);
            stopProgress = () => eventHandler.off('frame:ready', progressHandler);
            this.onDestroy(stopProgress);
        };
        for (const load of initialLoads) {
            void load.then((loaded) => {
                if (loaded) startStreamingProgress();
            });
        }

        // Collision data is not needed to draw the scene, and it can be larger than the splats
        // themselves: 5.65 MB against 4.28 MB for the coarsest LOD level on a traced scene. So
        // it is kept out of the reveal path below, which would otherwise sit on a blank poster
        // with everything needed to render already in memory. `attachCollision` wires it up
        // whenever it lands (applySettings loads it, `syncCollision`); the load and the reveal
        // can finish in either order, so whichever is second performs the attach.
        //
        // Nothing in the opening view depends on it. The scene always starts in `anim` mode, so
        // no collision-dependent controller is entered until the user takes over. Until it
        // attaches, `walkAllowed` stays false so walk mode cannot be entered without the data it
        // needs to place the camera, fly mode has no collision response, and nav targeting falls
        // back to splat depth instead of collision ray hits.

        // wait for the splats to load: those that fail are left out, and with none the scene
        // never reveals
        Promise.all([Promise.all(initialLoads), this.skyboxReady]).then(([loads]) => {
            // destroyed while loading: the app is gone, so there is nothing to wire up
            if (this.destroyed) return;
            this.splatsLanded = true;
            const loaded = loads.filter((load): load is SplatLoad => load !== null);
            if (loaded.length === 0) return;
            const firstSplat = loaded[0].entity;

            // the splats are under their nodes already; their bounds together are the scene's
            this.updateBounds();

            // A v2 document is migrated again now the splat's bounds and a sequence's duration
            // are known: with them it gets the camera and animation the v2 viewer made up. The
            // sections that came out the same keep their objects, so applySettings leaves them be
            const sequence = this.sequence;
            const next = this.remigrate?.({
                gsafDuration: sequence?.animated ? sequence.duration : undefined,
                bounds: this.sceneBounds
            });
            if (next) this.applySettings(keepUnchanged(this.settings, next));

            // the stochastic renderer leaves its frame's depth behind, so no pick pass is needed
            // while it draws; the pass picker serves the sorted renderer. Each is made on first
            // use, and the one in use follows the Stochastic setting
            let enginePicker: Picker | null = null;
            let framePicker: FrameDepthPicker | null = null;
            const activePicker = (): ScenePicker => {
                if (this.splatRenderer && this.global.quality.stochastic) {
                    framePicker ??= new FrameDepthPicker(app, camera, this.splatRenderer);
                    return framePicker;
                }
                enginePicker ??= new Picker(app, camera);
                return enginePicker;
            };
            this.picker = {
                pick: (x, y) => activePicker().pick(x, y),
                pickSurface: (x, y) => activePicker().pickSurface(x, y),
                pickVisibility: (points, radius) => activePicker().pickVisibility(points, radius),
                renderView: () => activePicker().renderView(),
                release: () => {
                    enginePicker?.release();
                    framePicker?.release();
                }
            };
            // for development pages (the bench measures pick noise), as splatRenderer:ready
            events.fire('picker:ready', this.picker);
            this.inputController = new InputController(global, this.picker, this.editing);

            // a generated animation's `auto` path chooses now the splats' bounds are known
            if (this.settings.animations?.some((a) => !a.tracks.every(isKeyed))) {
                this.player.setAnimations(this.played(this.settings), false, this.cameraNodes(), this.lookedAt());
            }
            // the start animations take their first pose now, paused until the first frame
            for (const index of this.editing ? [] : this.startAnimations()) {
                this.player.play(index);
                this.player.pause(index);
            }
            this.startLive();
            this.cameraManager = new CameraManager(global, sceneBound, this.liveOf(this.liveCamera), () =>
                this.livePose()
            );
            // a camera the user moves faces the node its node looks at, as a locked one does
            this.cameraManager.aim = () => this.liveAim();
            // the user's input on a locked camera hands the view to its takeover camera
            this.cameraManager.onTakeover = () => {
                const camera = this.liveCamera === null ? undefined : this.settings.elements?.camera?.[this.liveCamera];
                this.setLive(camera?.controls?.takeover ?? null, HANDOVER_DURATION);
            };
            // Play from a camera the user moves goes back to the locked camera the view left
            this.cameraManager.onResume = () => {
                // the editing view is no animation's
                if (this.editing) return null;
                const camera = this.resumeCamera();
                if (camera === null) return null;
                this.setLive(camera, HANDOVER_DURATION);
                return this.liveOf(camera);
            };
            // The animation driving the view moves only while the camera is in its mode, as in
            // v2: any other mode (an interrupt, a mode key, an annotation) freezes it where it is,
            // without pausing the timeline, and coming back resumes it unless the timeline is
            // paused
            const modeChanged = events.on('cameraMode:changed', (value: string, prev: string) => {
                // a refused change is undone by the camera manager before this runs
                if (state.cameraMode !== value) return;
                if (prev === 'anim' && value !== 'anim') {
                    // the user took the camera from it, or another camera became live
                    this.interruptView();
                } else if (value === 'anim') {
                    // the timeline's animation when it moves the camera now live, else the last
                    // started that does
                    const timeline = state.timelineAnimation;
                    const live = this.liveCamera;
                    const index =
                        timeline !== null && live !== null && this.player.cameras(timeline).includes(live)
                            ? timeline
                            : this.player.viewOf(live);
                    if (index !== null && !(index === timeline && state.animationPaused)) this.player.play(index);
                }
            });
            this.onDestroy(() => modeChanged.off());
            // v2 left the camera alone during an XR session, so its animation stood still until
            // the session ended
            const xrFreeze = events.on('xrMode:changed', (mode: unknown) => {
                const view = this.player.viewOf(this.liveCamera);
                if (view === null || state.cameraMode !== 'anim') return;
                if (mode !== null) {
                    this.player.pause(view);
                } else if (!(view === state.timelineAnimation && state.animationPaused)) {
                    this.player.play(view);
                }
            });
            this.onDestroy(() => xrFreeze.off());
            const pausedChanged = events.on('animationPaused:changed', (paused: boolean) => {
                const index = state.timelineAnimation;
                if (index === null || paused === this.player.isPaused(index)) return;
                if (paused) {
                    this.player.pause(index);
                } else if (!this.player.drivesView(index) || state.cameraMode === 'anim') {
                    // one driving the view resumes only in its camera mode, when the camera enters it
                    this.player.play(index);
                }
                app.renderNextFrame = true;
            });
            this.onDestroy(() => pausedChanged.off());
            const timelineChanged = events.on('timelineAnimation:changed', () => this.syncTimeline());
            this.onDestroy(() => timelineChanged.off());
            this.syncTimeline();
            if (this.editing) this.enterEditView();
            applyCamera(this.cameraManager.camera);

            // the first splat is what an object experience grabs
            this.xr.setGrabTarget(firstSplat, !this.cameraManager.isObjectExperience);

            // the vr flag's prompt (ui/vr-prompt.ts) can start a session from here on, where
            // startXR waits for the scene to finish loading: the camera is where the session
            // starts, and the rest of the scene streams in during it
            if (config.vr) {
                const promptStart = events.on('vrPrompt:start', () => {
                    if (this.destroyed || !state.canStartVR) return;
                    void this.xr.start('vr').catch(() => {
                        // a declined permission leaves the prompt up for another tap
                    });
                });
                this.onDestroy(() => promptStart.off());
                events.fire('vrPrompt:ready');
            }

            if (config.ui) {
                this.navCursor = new NavCursor(app, camera, null, events, state, config.reticle);
            }

            // hasCollision = collision data exists (drives fly-mode collision
            // detection and the voxel/mesh debug overlay availability).
            // walkAllowed = walk mode is offered to the user; requires both
            // collision data and a scene large enough to walk around in.
            this.attachCollision = (collision: Collision) => {
                this.collision = collision;
                if (this.inputController) this.inputController.collision = collision;
                // the editing view flies through it
                this.cameraManager.setCollision(this.editing ? null : collision);
                this.xr.setCollision(collision);
                if (this.navCursor) {
                    this.navCursor.collision = collision;
                }

                state.hasCollision = true;
                state.walkAllowed = isWalkAllowed(sceneBound, collision);

                // Create collision debug overlay (voxel uses a compute shader, mesh
                // uses standard line rendering). The voxel path requires WebGPU.
                if (collision instanceof VoxelCollision && renderer !== 'webgl') {
                    // The overlay ray-marches one screen-sized view, which an XR session's eyes
                    // would share, so it is off while one runs
                    const setOverlayEnabled = () => {
                        const value = state.collisionOverlayEnabled && state.xrMode === null;
                        // Upload the voxel data and allocate the screen-sized texture only
                        // when the debug overlay is first used.
                        if (value && !this.voxelOverlay) {
                            this.voxelOverlay = new VoxelDebugOverlay(app, collision, camera);
                            this.voxelOverlay.mode = config.heatmap ? 'heatmap' : 'overlay';
                        }
                        if (this.voxelOverlay) this.voxelOverlay.enabled = value;
                        app.renderNextFrame = true;
                    };
                    const onOverlay = events.on('collisionOverlayEnabled:changed', setOverlayEnabled);
                    const onXr = events.on('xrMode:changed', setOverlayEnabled);
                    this.collisionOff.push(
                        () => onOverlay.off(),
                        () => onXr.off()
                    );
                    state.hasCollisionOverlay = true;
                    setOverlayEnabled();
                } else if (collision instanceof MeshCollision) {
                    const overlay = new MeshDebugOverlay(app, collision, camera);
                    this.meshOverlay = overlay;
                    overlay.enabled = state.collisionOverlayEnabled;
                    state.hasCollisionOverlay = true;

                    const onOverlay = events.on('collisionOverlayEnabled:changed', (value: boolean) => {
                        overlay.enabled = value;
                        app.renderNextFrame = true;
                    });
                    this.collisionOff.push(() => onOverlay.off());
                }

                app.renderNextFrame = true;
            };

            // collision may already have landed while the splats were still streaming
            if (this.collisionReady) this.attachCollision(this.collisionReady);

            // the stochastic renderer if it draws now: switched off, it stays made but out
            const drawing = global.quality.stochastic ? this.splatRenderer : null;
            this.debugPanel = new DebugPanel(global, this.cameraManager, this.picker, drawing, {
                shown: () => !!this.miniStats?.enabled,
                show: (value) => this.setMiniStats(value)
            });

            // the budget, colour refresh and level-of-detail parameters are the quality module's
            // (quality.ts), from the Quality slider, the Stochastic setting and the session
            const applyPerfSettings = () => {
                const { quality } = this.global;
                gsplat.splatBudget = quality.budget * 1000000;
                gsplat.colorUpdateAngle = quality.colorUpdateAngle;
                gsplat.lodBehindPenalty = quality.lodBehindPenalty;
                gsplat.lodUpdateAngle = quality.lodUpdateAngle;
                for (const component of this.splatComponents()) {
                    component.lodRangeMin = 0;
                    component.lodRangeMax = 1000;
                }

                // request a frame so the param changes are processed (full work-buffer
                // rebuild) even when on-demand rendering is active and the camera is idle
                app.renderNextFrame = true;
            };

            if (config.fullload) {
                // reveal once full quality has finished loading (used for screenshots)
                applyPerfSettings();
            }

            const eventHandler = app.systems.gsplat;

            // Once on demand (autoRender is disabled at ready, below), render when gsplat streaming
            // produces new data a render would show (new LOD/world-state, pending sort). This also
            // keeps work-buffer texture lifetime coupled to the submit under app.autoRender = false.
            eventHandler.on('frame:request', () => {
                app.renderNextFrame = true;
            });

            // `ready && loading === 0` describes the state before streaming starts just as well
            // as the state after it finishes: on the first frame the octree instance has not run
            // its LOD pass yet, so nothing is in flight and the world trivially reports ready.
            // Taken at face value that revealed the scene on the first event, before a single
            // frame had rendered, which both skipped the whole loading bar and undid the coarse
            // LOD clamp above by running applyPerfSettings immediately. So require evidence that
            // the streamer has left that initial state: work in flight, or splats on screen.
            // Only octree content has a streaming phase to wait for; single-file content is fully
            // loaded before this handler is registered, so it must not be gated.
            const octree = this.splatComponents().some(
                (component) => (component.resource as GSplatOctreeResourceLike | null)?.octree
            );
            let streamingStarted = !octree;

            // a session that ends during loading leaves rendering every frame, which loading needs
            let revealed = false;
            const xrEnded = events.on('xrMode:changed', (mode) => {
                if (!mode && !revealed) app.autoRender = true;
            });
            this.onDestroy(() => xrEnded.off());

            const readyHandler = (camera: CameraComponent, layer: Layer, ready: boolean, loading: number) => {
                // `frame.gsplats` is the rendered splat count, the same stat the ministats panel
                // above reads. It covers an octree that renders before it reports work in flight.
                if (loading > 0 || app.stats.frame.gsplats > 0) {
                    streamingStarted = true;
                }

                if (ready && loading === 0 && streamingStarted) {
                    // scene is done with initial/reveal loading
                    eventHandler.off('frame:ready', readyHandler);

                    stopProgress?.();
                    state.progress = 100;

                    // switch to on-demand rendering (frame:request + camera-change detection),
                    // except in a session started while loading (the vr flag), which renders
                    // every frame until it ends
                    revealed = true;
                    if (!app.xr.active) app.autoRender = false;

                    // handle quality changes: the slider, the renderer (whose availability can
                    // move the budget) and the session
                    const perfHandles = [
                        events.on('quality:changed', applyPerfSettings),
                        events.on('performanceMode:changed', applyPerfSettings),
                        events.on('debugMode:changed', applyPerfSettings),
                        events.on('xrMode:changed', applyPerfSettings)
                    ];
                    this.onDestroy(() => perfHandles.forEach((handle) => handle.off()));
                    applyPerfSettings();
                    // and to splats added from here on
                    this.applyPerfSettings = applyPerfSettings;

                    // the stochastic renderer consumes the engine's world under whatever
                    // renderer mode the engine resolved; switching modes here would rebuild
                    // the work buffer for nothing
                    if (!this.splatRenderer) {
                        gsplat.renderer = rendererTable[renderer];
                    }

                    // wait for the first valid frame to complete rendering
                    app.once('frameend', () => {
                        events.fire('firstFrame');

                        // emit first frame event on window
                        window.firstFrame?.();
                    });
                }
            };

            eventHandler.on('frame:ready', readyHandler);
        }, ignoreLoadFailure);
    }

    // Makes the stochastic renderer the first time the quality module wants it, then switches it
    // in and out in place: off, it hands the splats back to the engine's renderer. Announces the
    // change for the parts that hold the renderer (the debug panel, the dev pages)
    private syncSplatRenderer() {
        const { app, config, events, camera, quality } = this.global;
        const wanted = quality.stochastic;
        if (wanted && !this.splatRenderer) {
            const worldLayer = app.scene.layers.getLayerByName('World');
            // the budget this instance asks for must fit the device's storage binding
            const budget = quality.budget * 1000000;
            if (!StochasticSplatRenderer.cacheFits(app.graphicsDevice, budget)) {
                console.warn(
                    `stochastic renderer: a ${quality.budget}M splat budget exceeds this device's storage binding limit; the sorted renderer draws`
                );
            } else if (worldLayer) {
                this.splatRenderer = new StochasticSplatRenderer(app, camera.camera, worldLayer, {
                    source: config.splatSource,
                    mode: quality.stochasticMode,
                    variant: config.variant,
                    requestFrame: () => this.frameGate.request(),
                    opacity: (node) => this.modifiers.opacityOf(node),
                    transition: (node) => this.modifiers.transitionOf(node),
                    effects: this.modifiers.direct
                });
            }
        }
        // in the mode wanted, which the debug controls change on a renderer already made
        if (wanted) this.splatRenderer?.setMode(quality.stochasticMode);
        this.splatRenderer?.setEnabled(wanted);
        events.fire('splatRenderer:changed', wanted ? this.splatRenderer : null);
    }

    private requireAlive(method: string): void {
        if (this.destroyed) {
            throw new Error(`${method}: the viewer has been destroyed`);
        }
    }

    private requireLoaded(method: string): void {
        this.requireAlive(method);
        if (!this.global.state.loaded) {
            throw new Error(`${method}: the viewer is not loaded`);
        }
    }

    frameScene(): void {
        this.requireLoaded('frameScene');
        this.global.events.fire('inputEvent', 'frame');
    }

    resetCamera(): void {
        this.requireLoaded('resetCamera');
        this.global.events.fire('inputEvent', 'reset');
    }

    /** The view's pose: world space, or the local space of `node`. For authoring tools. */
    getViewPose(node?: number): CameraPose {
        this.requireLoaded('getViewPose');
        const { camera } = this.cameraManager;
        const position = camera.position.clone();
        const lookAt = new Vec3();
        camera.calcFocusPoint(lookAt);
        if (node !== undefined) {
            const inverse = new Mat4().copy(this.graph.entity(node).getWorldTransform()).invert();
            inverse.transformPoint(position, position);
            inverse.transformPoint(lookAt, lookAt);
        }
        return {
            position: [position.x, position.y, position.z],
            lookAt: [lookAt.x, lookAt.y, lookAt.z],
            fov: camera.fov
        };
    }

    /**
     * Edit or play, for authoring tools. Editing, the view orbits and flies as the visitor's does,
     * free of the experience's cameras, limits and collision, and the tool can place it
     * ({@link setEditView}); every animation stops with the document's values back, and the
     * visitor's clicks and keys are off; the annotations show, and selecting one doesn't move the
     * view. Playing starts the experience again as a visitor gets it: the start camera, the start
     * animations from 0, the controls. Takes effect at once, or when the scene loads.
     *
     * @param mode - 'edit' or 'play'.
     */
    setMode(mode: 'edit' | 'play'): void {
        this.requireAlive('setMode');
        const editing = mode === 'edit';
        if (editing === this.editing) return;
        this.editing = editing;
        // playing starts with the camera in no volume, so `enter` fires for those it starts in
        this.volumesInside.clear();
        const { app, root, state } = this.global;
        root.classList.toggle('sse-editing', editing);
        this.global.events.fire('authoringMode:changed', mode);
        if (editing) this.sounds.setPlaying(false);
        this.applyPlayingEffects();
        this.applyEditHidden();
        app.renderNextFrame = true;
        // before the scene has loaded, the load reads the flag
        if (!this.cameraManager) return;
        if (!editing) {
            // editing comes back to the view as it was left
            this.editView = this.currentView();
            this.editMode = state.cameraMode === 'fly' ? 'fly' : 'orbit';
        }
        this.inputController?.destroy();
        this.inputController = new InputController(this.global, this.picker, editing);
        if (editing) {
            state.selectedAnnotation = null;
            this.fading = null;
            this.resetAnimations();
            this.cameraManager.setCollision(null);
            this.enterEditView();
        } else {
            if (this.collision) this.inputController.collision = this.collision;
            this.cameraManager.setCollision(this.collision);
            this.restart();
        }
    }

    // The editing view: a camera with no limits, orbiting and flying, where editing was left (or the
    // view as it is, the first time)
    private enterEditView() {
        this.cameraManager.setCamera(this.editLive(this.editView ?? this.currentView(), this.editMode), null);
    }

    // The view as it is, world space
    private currentView() {
        const { camera } = this.cameraManager;
        const target = new Vec3();
        camera.calcFocusPoint(target);
        return { position: camera.position.clone(), target, fov: camera.fov };
    }

    // The editing view as a live camera the user moves, in a mode
    private editLive(view: { position: Vec3; target: Vec3; fov: number }, mode: 'orbit' | 'fly'): LiveCamera {
        return { home: { ...view, controls: { modes: ['orbit', 'fly'], mode } }, locked: false };
    }

    /**
     * Places the view while editing, in world space, keeping its mode; before the scene loads, or
     * while playing, it's where editing starts.
     *
     * @param position - The eye.
     * @param target - The point looked at, and orbited.
     * @param fov - Field of view, degrees.
     * @param transition - Glide there rather than cut.
     */
    setEditView(position: ArrayLike<number>, target: ArrayLike<number>, fov: number, transition = false): void {
        this.requireAlive('setEditView');
        const view = {
            position: new Vec3(position[0], position[1], position[2]),
            target: new Vec3(target[0], target[1], target[2]),
            fov
        };
        if (!this.editing || !this.cameraManager) {
            this.editView = view;
            return;
        }
        const mode = this.global.state.cameraMode === 'fly' ? 'fly' : 'orbit';
        this.cameraManager.setCamera(
            this.editLive(view, mode),
            transition ? { type: 'blend', duration: EDIT_GLIDE_SECONDS } : null
        );
        this.global.app.renderNextFrame = true;
    }

    /**
     * Keeps a radius about the scene's center inside the editing view's clipping planes, for a
     * tool's widgets around the scene. The scene's own radius when smaller.
     *
     * @param reach - The radius, world units.
     */
    setEditReach(reach: number): void {
        this.requireAlive('setEditReach');
        this.editReach = reach;
        this.global.app.renderNextFrame = true;
    }

    /** Lets go of the press moving the editing view, as when a tool's widget takes it. */
    releaseEditInput(): void {
        if (this.editing) this.inputController?.release();
    }

    /**
     * Shows an animation at a time while editing, for an authoring tool's timeline: every value it
     * writes, at that time on its clock, whatever else would own it. The tool places the view
     * itself. Null shows the document's values again. Ignored while playing.
     *
     * @param index - The animation, or null.
     * @param time - Seconds on its clock.
     */
    previewAnimation(index: number | null, time: number, through: number | null = null): void {
        this.requireAlive('previewAnimation');
        if (!this.editing) return;
        // values another animation wrote, or one that isn't previewed now, go back first
        if (index !== this.previewing) {
            this.restoreValues();
            this.previewing = index;
        }
        this.previewThrough = index === null ? null : through;
        if (index !== null) this.player.sample(index, time);
        this.global.app.renderNextFrame = true;
    }

    // The animation an authoring tool previews while editing, or null
    private previewing: number | null = null;

    // The camera the tool's view looks through while it previews, whose fade it shows, or null
    private previewThrough: number | null = null;

    // The camera the view is through: while editing, the one the tool says it looks through (as
    // it previews, or not), or none; otherwise the live camera
    private shownCamera() {
        if (this.editing) return this.previewThrough ?? this.viewThrough;
        return this.liveCamera;
    }

    // The fade the frame shows: the camera the view is through's, none while editing without one.
    // Arriving at a camera, it eases from the fade shown before, and a fade transition darkens it
    private fadeShown() {
        const camera = this.shownCamera();
        let fade = camera === null ? 0 : this.cameraFade(camera);
        if (this.editing) return fade;
        const blend = this.blendFrom;
        if (blend) fade = blend.fade + (fade - blend.fade) * easeOut(Math.min(1, blend.elapsed / blend.duration));
        const fading = this.fading;
        if (fading) fade = Math.max(fade, 1 - Math.abs((2 * fading.elapsed) / fading.duration - 1));
        return Math.min(1, Math.max(0, fade));
    }

    // The look the frame shows: while editing, the tool's if it gives one; the camera the view is
    // through's, else the start camera's. Arriving at a camera, it blends from the look before, as
    // the fade does
    private lookShown() {
        const { looks, elements, start } = this.settings;
        if (this.editing && this.editLook !== null && looks[this.editLook]) return looks[this.editLook];
        const lookOf = (index: number | null) => looks[elements?.camera?.[index ?? start?.camera ?? 0]?.look ?? 0] ?? looks[0];
        const look = lookOf(this.shownCamera());
        const blend = this.editing ? null : this.blendFrom;
        if (!blend) return look;
        const before = lookOf(blend.camera);
        return before === look ? look : blendLooks(before, look, easeOut(Math.min(1, blend.elapsed / blend.duration)));
    }

    // The look last applied to the frame
    private appliedLook: Look | null = null;

    // Applies a look: tone mapping, and the post effects when CameraFrame renders
    private applyLook(look: Look) {
        const { camera, config } = this.global;
        this.appliedLook = look;
        if (this.cameraFrame) {
            this.cameraFrame.rendering.toneMapping = tonemapTable[look.tonemapping];
            applyPostEffectSettings(this.cameraFrame, config.nofx ? disabledPostEffects : look.postEffects);
            this.cameraFrame.update();
        } else {
            camera.camera.toneMapping = tonemapTable[look.tonemapping];
        }
    }

    /**
     * Says which effects play while editing: those that move over time and aren't listed rest.
     * Null lets every effect play. Play mode plays them all. For authoring tools.
     *
     * @param effects - Indices into `elements.effect`, or null for all of them.
     */
    setPlayingEffects(effects: readonly number[] | null): void {
        this.requireAlive('setPlayingEffects');
        this.playingEffects = effects;
        this.applyPlayingEffects();
    }

    // The effects an authoring tool lets play while editing; null for all
    private playingEffects: readonly number[] | null = null;

    /**
     * Hides what a tool's own view of the scene leaves out while editing, which playing ignores:
     * nodes, with everything under them (their annotations' hotspots too), every splat, or every
     * annotation. For authoring tools.
     *
     * @param hidden - Indices into `nodes`, and whether splats and annotations hide.
     */
    setEditHidden(hidden: EditHidden): void {
        this.requireAlive('setEditHidden');
        this.editHidden = hidden;
        this.applyEditHidden();
    }

    // What an authoring tool hides while editing, and the nodes hidden now
    private editHidden: EditHidden = {};

    private hiddenNow = new Set<number>();

    // While editing, what a tool hides is off; playing, nothing is. Not until the scene has loaded,
    // whose splats must draw to finish loading
    private applyEditHidden() {
        const { nodes = [], annotations = false } = this.editHidden;
        const count = this.settings.nodes.length;
        const hiding = this.editing && this.global.state.loaded;
        this.global.root.classList.toggle('sse-annotations-hidden', hiding && annotations);
        (this.settings.elements?.splat ?? []).forEach((_, index) => this.showSplat(index));
        const next = new Set(hiding ? nodes.filter((i) => i < count) : []);
        const changed = next.size !== this.hiddenNow.size || [...next].some((i) => !this.hiddenNow.has(i));
        for (const i of this.hiddenNow) if (!next.has(i) && i < count) this.graph.entity(i).enabled = true;
        for (const i of next) this.graph.entity(i).enabled = false;
        this.hiddenNow = next;
        if (changed) this.global.events.fire('annotations:changed');
        this.global.app.renderNextFrame = true;
    }

    // While editing, the effects not let play rest; playing, none does
    private applyPlayingEffects() {
        const listed = this.playingEffects;
        this.modifiers.setResting(
            this.editing && listed ? (index) => !listed.includes(index) : () => false
        );
    }

    /**
     * Says which camera the view looks through while editing, whose look and fade the frame
     * shows; null for none, when the frame shows the start camera's look and no fade. An
     * animation previewed through a camera shows that one's instead. For authoring tools.
     *
     * @param camera - An index into `elements.camera`, or null.
     */
    setViewThrough(camera: number | null): void {
        this.requireAlive('setViewThrough');
        this.viewThrough = camera;
        this.global.app.renderNextFrame = true;
    }

    // The camera an authoring tool's view looks through while editing, or null
    private viewThrough: number | null = null;

    /**
     * Says which look the frame shows while editing, in place of the camera's, so a tool editing a
     * look sees it; null for the camera's. Ignored while playing. For authoring tools.
     *
     * @param look - An index into `looks`, or null.
     */
    setEditLook(look: number | null): void {
        this.requireAlive('setEditLook');
        this.editLook = look;
        this.global.app.renderNextFrame = true;
    }

    // The look an authoring tool shows while editing, or null for the camera's
    private editLook: number | null = null;

    // A camera's fade as shown: as an animation or a `set` wrote it, else its own
    private cameraFade(camera: number) {
        return this.animatedFade.get(camera) ?? this.settings.elements?.camera?.[camera]?.fade ?? 0;
    }

    // A camera's field of view as shown: as an animation or a `set` wrote it, else its own
    private cameraFov(camera: number) {
        return this.animatedFov.get(camera) ?? this.settings.elements?.camera?.[camera]?.fov ?? 60;
    }

    // Each camera's node, by camera index, for the player to tell which animations move a camera
    private cameraNodes() {
        return (this.settings.elements?.camera ?? []).map((camera) => camera.node);
    }

    // The node each locked camera's node looks at, by camera index, which moving moves its view
    private lookedAt(settings: ExperienceSettings = this.settings) {
        return (settings.elements?.camera ?? []).map((camera) =>
            isLocked(camera) ? settings.nodes[camera.node]?.lookAt?.node : undefined
        );
    }

    // The animations as the player plays them: a generated one's tracks made, `auto` choosing by
    // whether its camera rests inside the splats' bounds, a node looked at carried into the
    // camera's space
    private played(settings: ExperienceSettings) {
        return playedAnimations(
            settings,
            (node) => this.sceneBound.containsPoint(this.graph.worldPosition(node)),
            (point, from, to) => this.graph.carry(point, from, to)
        );
    }

    // Every animation stops, and the values they wrote go back to the document's
    private resetAnimations() {
        this.player.setAnimations(this.played(this.settings), true, this.cameraNodes(), this.lookedAt());
        this.restoreValues();
        this.syncTimeline(this.firstTimeline(this.settings));
    }

    // The values animations write, back to the document's: the sky, the fog distance, each
    // splat's visibility and sequence time, whether each effect acts, each node's transform, each
    // camera's fade. Nothing is previewed after
    private restoreValues() {
        this.previewing = null;
        this.previewThrough = null;
        this.animatedFade.clear();
        this.animatedFov.clear();
        this.visibility.clear();
        this.modifiers.clearEnabled();
        this.sounds.clearAnimated();
        this.global.app.renderNextFrame = true;
        this.graph.restore();
        this.animatedSky = {};
        this.animatedFogDistance = null;
        this.applySkyValues(this.settings.background.skybox);
        this.applyFog();
        this.splats.forEach((slot, index) => {
            this.showSplat(index);
            slot.loaded?.sequence?.setTime(0);
        });
    }

    // The experience from its start, as the load begins it: the start animations playing from 0,
    // and the view cut to the host's start, else the camera one of them moves, else the start
    // camera
    private restart() {
        const { config } = this.global;
        this.resetAnimations();
        if (!(config.noanim || config.vr)) {
            for (const index of this.startAnimations()) this.player.play(index);
        }
        this.syncTimeline();
        this.sounds.setPlaying(true);
        this.fading = null;
        this.startLive();
        this.cameraManager.restart(this.liveOf(this.liveCamera));
        this.selectStart();
    }

    // Where the host starts the experience (the `start` option): the camera it names, or the
    // annotation it names with that annotation's camera. Nulls for none, or a name matching
    // nothing; `given` when either matched
    private hostStart() {
        const { start } = this.global.config;
        const { elements } = this.settings;
        const annotation =
            start?.annotation === undefined
                ? -1
                : (elements?.annotation ?? []).findIndex((a) => a.title === start.annotation);
        const named =
            start?.camera === undefined
                ? -1
                : (elements?.camera ?? []).findIndex((c) => elementName(this.settings, c) === start.camera);
        // an annotation named no camera is framed by the one the experience starts on
        const camera =
            annotation >= 0
                ? (this.framing(elements!.annotation![annotation], this.settings.start?.camera ?? null) ?? -1)
                : named;
        return {
            camera: camera >= 0 ? camera : null,
            annotation: annotation >= 0 ? annotation : null,
            given: annotation >= 0 || named >= 0
        };
    }

    // The start animations that play: every one, but those moving a camera when the host starts
    // the experience somewhere of its own, so a tour doesn't run unseen until Play joins it
    private startAnimations() {
        const all = this.settings.start?.animations ?? [];
        return this.hostStart().given ? all.filter((index) => !this.player.drivesView(index)) : all;
    }

    // The first live camera: the host's, else the start camera. The host's annotation is seen
    // from its view
    private startLive() {
        const host = this.hostStart();
        this.viewedAnnotation = host.annotation !== null && host.camera !== null ? host.annotation : null;
        this.setLive(host.camera ?? this.settings.start?.camera ?? null);
        // a fresh start has left no camera yet
        this.lastLocked = null;
    }

    // The host's annotation, selected as the experience starts; the view is already at it
    private selectStart() {
        const { annotation } = this.hostStart();
        if (annotation !== null) this.global.state.selectedAnnotation = annotation;
    }

    /** Moves the view to a pose in world space, or in the local space of `node`. */
    setViewPose(pose: CameraPose, node?: number, transition = true): void {
        this.requireLoaded('setViewPose');
        this.cameraManager.goto(
            this.graph.toWorld(node, pose.position),
            this.graph.toWorld(node, pose.lookAt),
            pose.fov,
            transition
        );
    }

    toggleWalk(): void {
        this.requireLoaded('toggleWalk');
        this.global.events.fire('inputEvent', 'toggleWalk');
    }

    selectAnnotation(index: number | null): void {
        this.requireLoaded('selectAnnotation');
        const { state, app } = this.global;
        const annotations = this.settings.elements?.annotation ?? [];
        if (index !== null) {
            if (!Number.isInteger(index) || index < 0 || index >= annotations.length) {
                throw new RangeError('selectAnnotation: index must be an integer in range or null');
            }
            // its camera becomes live, arriving by its transition at the annotation's view, else its
            // home; the live camera framing it flies to its view, and stays put without one. With
            // no camera it shows in place. While editing, the tool places the view
            const { view } = annotations[index];
            const camera = this.framing(annotations[index]);
            const named = annotationCamera(this.settings, annotations[index]) !== undefined;
            const cameras = this.settings.elements?.camera ?? [];
            if (camera !== undefined && camera < cameras.length && (named || view) && !this.editing) {
                this.viewedAnnotation = view ? index : null;
                this.arrive(camera, cameras[camera].transition ?? null);
            }
        }
        state.selectedAnnotation = index;
        app.renderNextFrame = true;
    }

    /**
     * Makes a camera live, arriving by its transition: a locked one's view follows its node, and one
     * the user moves goes to its home in its own mode. The camera already live, or fading in, stays
     * as it is: no transition, and the view where the user put it (Reset goes home).
     *
     * @param index - An index into `elements.camera`.
     */
    setCamera(index: number): void {
        this.requireLoaded('setCamera');
        const cameras = this.settings.elements?.camera ?? [];
        if (!Number.isInteger(index) || index < 0 || index >= cameras.length) {
            throw new RangeError('setCamera: index must be an integer in range');
        }
        if (index === (this.fading?.camera ?? this.liveCamera)) return;
        this.viewedAnnotation = null;
        this.arrive(index, cameras[index].transition ?? null);
    }

    // Arrives at a camera by a transition: a fade goes dark, cuts at its middle, and comes back;
    // anything else goes live at once
    private arrive(index: number, transition: Transition | null) {
        // while editing, the view is the tool's; playing starts from the start camera
        if (this.editing) return;
        this.fading = null;
        if (transition?.type === 'fade' && (transition.duration ?? 0) > 0) {
            this.fading = { camera: index, duration: transition.duration, elapsed: 0 };
            this.global.app.renderNextFrame = true;
            return;
        }
        this.goLive(index, transition);
    }

    // Makes a camera live now, the view arriving as `arrival` says
    private goLive(index: number | null, arrival: Arrival) {
        const { state } = this.global;
        const prev = this.liveCamera;
        const prevMode = state.cameraMode;
        // another camera going live leaves the annotation's view behind
        const viewed = this.viewedAnnotation === null ? undefined : this.settings.elements?.annotation?.[this.viewedAnnotation];
        if (viewed && this.framing(viewed, prev) !== index) {
            this.viewedAnnotation = null;
        }
        // the blend of fade and look lasts as long as the view's transition, known once it starts
        this.setLive(index, HANDOVER_DURATION);
        this.cameraManager.setCamera(this.liveOf(index), arrival);
        if (this.blendFrom) {
            const duration = this.cameraManager.transitionDuration();
            if (duration > 0) this.blendFrom.duration = duration;
            else this.blendFrom = null;
        }
        // from one locked camera to another: no change of mode paused the animation that moved it
        if (prevMode === 'anim' && state.cameraMode === 'anim' && prev !== index) this.interruptView();
    }

    // Moves a fade transition on, cutting to its camera at the middle, and the blend of fade and
    // look from the camera before
    private advanceArrival(deltaTime: number) {
        const { app } = this.global;
        const fading = this.fading;
        if (fading) {
            const half = fading.duration / 2;
            const crossed = fading.elapsed < half && fading.elapsed + deltaTime >= half;
            fading.elapsed += deltaTime;
            if (crossed) this.goLive(fading.camera, null);
            if (fading.elapsed >= fading.duration) this.fading = null;
            app.renderNextFrame = true;
        }
        const blend = this.blendFrom;
        if (blend) {
            blend.elapsed += deltaTime;
            if (blend.elapsed >= blend.duration) this.blendFrom = null;
            app.renderNextFrame = true;
        }
    }

    // The animation driving the view stops driving it: paused, and `interrupt` fired, unless it
    // had finished
    // The animation driving the view the user or another camera took: the one moving the locked
    // camera left, or still live
    private interruptView() {
        const live = this.liveCamera;
        const camera = live !== null && isLocked(this.settings.elements!.camera![live]) ? live : this.lastLocked;
        const view = this.player.viewOf(camera);
        if (view !== null && !this.player.finished(view) && !this.player.isPaused(view)) {
            this.player.pause(view);
            this.fireEvent({ animation: view }, 'interrupt', this.settings.animations?.[view]?.on?.interrupt);
        }
    }

    // The locked camera the view last left, for Play and scrubbing to go back to; null before any
    private lastLocked: number | null = null;

    /**
     * The camera Play and scrubbing go back to: the locked camera the view last left, when the
     * timeline's animation moves it or moves no camera; else the first camera the timeline's
     * animation moves. Null for none.
     *
     * @returns The camera's index, or null.
     */
    private resumeCamera(): number | null {
        const timeline = this.global.state.timelineAnimation;
        const moved = timeline === null ? [] : this.player.cameras(timeline);
        const left = this.lastLocked;
        if (left !== null && (moved.length === 0 || moved.includes(left))) return left;
        return moved[0] ?? null;
    }

    // A fade transition under way: the camera it cuts to at its middle, seconds in and in all
    private fading: { camera: number; duration: number; elapsed: number } | null = null;

    // The camera live before the last switch, the fade then shown, and the switch's progress in
    // seconds, while the frame eases from its fade and look to the live camera's
    private blendFrom: { camera: number | null; fade: number; elapsed: number; duration: number } | null = null;

    /**
     * Runs actions in order, as an event runs its `on` list. Each is reported on `events` as
     * `action`, with the event's source, or null for a host's list. Actions naming an entry that
     * doesn't exist, and unknown actions, are skipped, unreported.
     *
     * @param actions - The actions.
     * @param source - What fired them, or null.
     */
    runActions(actions: readonly Action[], source: EventSource | null = null): void {
        this.requireLoaded('runActions');
        if (this.eventDepth >= MAX_EVENT_DEPTH) {
            console.warn('Events set each other off too deeply; the rest are skipped');
            return;
        }
        this.eventDepth++;
        try {
            for (const action of actions) this.runAction(action, source);
        } finally {
            this.eventDepth--;
        }
    }

    private runAction(action: Action, source: EventSource | null) {
        const { events, app } = this.global;
        const { animations, elements } = this.settings;
        const inRange = (list: readonly unknown[] | undefined, index: number) =>
            Number.isInteger(index) && index >= 0 && index < (list?.length ?? 0);
        const runnable =
            action.action === 'playAnimation' || action.action === 'stopAnimation'
                ? inRange(animations, action.animation)
                : action.action === 'setCamera'
                  ? inRange(elements?.camera, action.camera)
                  : action.action === 'selectAnnotation'
                    ? inRange(elements?.annotation, action.annotation)
                    : action.action === 'playSound' || action.action === 'stopSound'
                      ? inRange(elements?.sound, action.sound)
                      : KNOWN_ACTIONS.has(action.action);
        if (!runnable) return;
        events.fire('action', action, source);
        switch (action.action) {
            case 'playAnimation':
                this.playAnimation(action.animation);
                break;
            case 'stopAnimation':
                this.stopAnimation(action.animation);
                break;
            case 'set': {
                const values = Object.fromEntries(
                    Object.entries(action.values).map(([name, value]) => [
                        name,
                        typeof value === 'number' ? [value] : value
                    ])
                );
                this.player.set(action.target, values, action.duration ?? 0);
                app.renderNextFrame = true;
                break;
            }
            case 'setCamera':
                this.setCamera(action.camera);
                break;
            case 'selectAnnotation':
                this.selectAnnotation(action.annotation);
                break;
            case 'playSound':
                this.sounds.play(action.sound);
                break;
            case 'stopSound':
                this.sounds.stop(action.sound);
                break;
            // `openScene` and `custom` only notify the host, which follows them
        }
    }

    // Reports an event to the host and runs its actions; nothing fires while a tool edits
    private fireEvent(source: EventSource, name: string, actions: readonly Action[] | undefined) {
        if (this.editing || !this.global.state.loaded) return;
        this.global.events.fire('event', source, name);
        if (actions?.length) this.runActions(actions, source);
    }

    // Whether a world point is inside a volume: inside any of its shapes, each in its node's space
    private inVolume(volume: Volume, point: Vec3) {
        return volume.shapes.some((shape) => {
            inverse.copy(this.graph.entity(shape.node).getWorldTransform()).invert();
            inverse.transformPoint(point, local);
            return shapeContains(shape, local.x, local.y, local.z);
        });
    }

    // The viewer camera's position (the head's, in XR) against each volume: entering or leaving
    // one fires its event
    private updateVolumes() {
        const volumes = this.settings.elements?.volume ?? [];
        if (!volumes.length || this.editing || !this.global.state.loaded) return;
        const eye = this.global.camera.getPosition();
        volumes.forEach((volume, index) => {
            const inside = this.inVolume(volume, eye);
            if (inside === this.volumesInside.has(index)) return;
            if (inside) this.volumesInside.add(index);
            else this.volumesInside.delete(index);
            const name = inside ? 'enter' : 'exit';
            this.fireEvent({ volume: index }, name, volume.on?.[name]);
        });
    }

    // A click at a point of the view (0 to 1 across and down): its pick point, the splats under
    // it, fires `click` on each volume with click actions that it lands in. Only picks when a
    // volume has them
    private async clickVolumes(x: number, y: number) {
        const volumes = this.settings.elements?.volume ?? [];
        if (this.editing || !this.global.state.loaded || !this.picker || !volumes.some((v) => v.on?.click)) return;
        const point = await this.picker.pick(x, y);
        if (!point || this.destroyed) return;
        (this.settings.elements?.volume ?? []).forEach((volume, index) => {
            if (volume.on?.click && this.inVolume(volume, point)) {
                this.fireEvent({ volume: index }, 'click', volume.on.click);
            }
        });
    }

    /** Plays an animation, as a `playAnimation` action does; a controllable one is selected. */
    playAnimation(index: number): void {
        this.requireLoaded('playAnimation');
        this.requireAnimation('playAnimation', index);
        const { state } = this.global;
        if (this.player.animation(index).controllable) state.timelineAnimation = index;
        this.player.play(index);
        this.syncTimeline();
        this.global.app.renderNextFrame = true;
    }

    /** Stops an animation; its values stay where they are. */
    stopAnimation(index: number): void {
        this.requireLoaded('stopAnimation');
        this.requireAnimation('stopAnimation', index);
        this.player.stop(index);
        this.syncTimeline();
    }

    /** Each animation's name, whether it is controllable, and whether it is playing. */
    get animations() {
        return (this.settings.animations ?? []).map((animation, i) => ({
            name: animation.name,
            controllable: animation.controllable,
            playing: this.player.isPlaying(i) && !this.player.isPaused(i)
        }));
    }

    private requireAnimation(method: string, index: number) {
        if (!Number.isInteger(index) || index < 0 || index >= this.player.count) {
            throw new RangeError(`${method}: index must be an integer in range`);
        }
    }

    setMoveInput(x: number, z: number): void {
        this.requireLoaded('setMoveInput');
        if (!Number.isFinite(x) || !Number.isFinite(z)) {
            throw new Error('setMoveInput: axes must be finite numbers');
        }
        this.inputController?.setMoveInput(Math.max(-1, Math.min(1, x)), Math.max(-1, Math.min(1, z)));
    }

    async requestFullscreen(): Promise<void> {
        this.requireAlive('requestFullscreen');
        return this.untilDestroyed(this.fullscreen.request());
    }

    async exitFullscreen(): Promise<void> {
        this.requireAlive('exitFullscreen');
        return this.untilDestroyed(this.fullscreen.exit());
    }

    async startXR(mode: XrMode): Promise<void> {
        this.requireLoaded('startXR');
        return this.xr.start(mode);
    }

    async endXR(): Promise<void> {
        this.requireAlive('endXR');
        return this.xr.end();
    }

    seek(time: number): void {
        this.seekTo(time).catch(() => {
            // a sequence's failed decode, which the player has already reported
        });
    }

    // seek(), resolving once the frame at `time` is ready to render: at once for the camera's
    // animation, once decoded for a sequence's
    private seekTo(time: number): Promise<void> {
        this.requireLoaded('seek');
        const { state, app } = this.global;
        if (!state.hasAnimation || state.timelineAnimation === null) {
            throw new Error('seek: no animation track');
        }
        if (!Number.isFinite(time)) {
            throw new Error('seek: time must be finite');
        }
        app.renderNextFrame = true;
        const index = state.timelineAnimation;
        this.player.seek(index, time);
        state.animationTime = this.player.time(index);
        // scrubbing an animation moving cameras goes back to one, as Play does
        const camera = this.player.drivesView(index) ? this.resumeCamera() : null;
        if (camera !== null && camera !== this.liveCamera) this.goLive(camera, 'handover');
        // a sequence's frame lands once decoded
        return this.sequence ? this.sequence.seek(this.sequence.time) : Promise.resolve();
    }

    /**
     * Render the scene, with post effects, into an offscreen supersampled target, GPU
     * box-downsample it to the requested size and return just that small buffer. Waits for
     * the first frame. The capture target is created lazily on first use — no flag and no
     * preserveDrawingBuffer needed, and it works on both WebGL and WebGPU.
     */
    captureFrame({ time, width = 480, height = width, supersample }: CaptureOptions = {}): Promise<CaptureResult> {
        const run = async () => {
            await this.ready;
            if (this.destroyed) {
                throw new Error('captureFrame: the viewer has been destroyed');
            }
            const { app, camera, state } = this.global;
            if (!this.capture) {
                this.capture = new Capture(app, camera.camera, () => this.cameraFrame ?? null);
            }
            const grab = this.capture.grab({
                time,
                width,
                height,
                supersample,
                scrub: async (t) => {
                    if (state.hasAnimation) {
                        state.animationPaused = true;
                        await this.seekTo(t);
                    }
                }
            });
            return this.untilDestroyed(grab);
        };
        const result = this.captureQueue.then(run, run);
        this.captureQueue = result.then(
            () => {
                // intentionally ignored
            },
            () => {
                // intentionally ignored
            }
        );
        return result;
    }

    /**
     * Settle `work` when the viewer is destroyed, whatever it is waiting on. Racing rather than
     * cancelling, because the waits are the engine's; `work` runs on to completion unobserved,
     * and the race counts as its handler, so a late failure is not reported as unhandled.
     */
    private untilDestroyed<T>(work: Promise<T>): Promise<T> {
        let onAbort!: (reason: Error) => void;
        const aborted = new Promise<never>((_resolve, reject) => {
            onAbort = reject;
        });
        this.abortHandlers.add(onAbort);
        return Promise.race([work, aborted]).finally(() => {
            // releases the signal, and with it this race and its result
            this.abortHandlers.delete(onAbort);
        });
    }

    /**
     * Register cleanup to run from {@link destroy}, for things the caller set up around the
     * viewer (the canvas resize observer, document-level listeners). Runs immediately if the
     * viewer is already destroyed.
     *
     * @param fn - Cleanup to run.
     */
    onDestroy(fn: () => void) {
        if (this.destroyed) {
            fn();
            return;
        }
        this.disposers.push(fn);
    }

    /**
     * Show or hide the engine's MiniStats panel. While shown the viewer renders every frame, so
     * the graphs keep moving.
     */
    setMiniStats(value: boolean) {
        if (value === !!this.miniStats?.enabled) return;
        // hidden by disabling rather than destroying: the engine's destroy() leaves its stats
        // timers reading every frame and its buffers allocated, so a panel per toggle would pile
        // them up until teardown
        if (this.miniStats) {
            this.miniStats.enabled = value;
            // the panel's transparent div would keep catching clicks over the canvas
            this.miniStats.div.style.display = value ? '' : 'none';
            if (value) {
                // enabling turns every graph on, the text-only size's too: its size puts them back
                const size = this.miniStats.activeSizeIndex;
                this.miniStats.activeSizeIndex = size;
                this.global.app.renderNextFrame = true;
            }
            return;
        }
        const options = MiniStats.getDefaultOptions() as NonNullable<ConstructorParameters<typeof MiniStats>[1]>;
        options.cpu.enabled = false;
        options.stats = options.stats.filter((s) => s.name !== 'DrawCalls');
        options.stats.push({
            name: 'Splats',
            stats: ['frame.gsplats'],
            decimalPlaces: 3,
            multiplier: 1 / 1000000,
            unitsName: 'M',
            watermark: 5
        } as (typeof options.stats)[number]);
        this.miniStats = new MiniStats(this.global.app, options);
        this.global.app.renderNextFrame = true;
    }

    /**
     * Tear the viewer down: stop rendering, remove every listener it added to the window,
     * document and canvas, restore the globals it patched, and release the graphics device.
     * Safe to call before loading has finished, and idempotent.
     *
     * Finally removes the instance root, and with it the canvas and ui subtree createViewer
     * built. Their element listeners go with them.
     */
    destroy() {
        if (this.destroyed) return;
        this.destroyed = true;

        // settle anything waiting on an engine event, before the handlers go
        const gone = () => new Error('the viewer has been destroyed');
        this.failReady(gone());
        for (const onAbort of this.abortHandlers) {
            onAbort(gone());
        }
        this.abortHandlers.clear();

        const { app } = this.global;

        this.fullscreen.destroy();
        this.xr.destroy();

        // subsystems holding listeners on the canvas, window or document, or gpu resources
        // outside the entity hierarchy
        this.debugPanel?.destroy();
        this.navCursor?.destroy();
        this.inputController?.destroy();
        this.voxelOverlay?.destroy();
        this.meshOverlay?.destroy();
        this.picker?.release();
        this.splatRenderer?.destroy();
        this.splatRenderer = null;
        this.capture?.destroy();
        this.capture = null;
        if (this.cameraFrame) {
            this.cameraFrame.destroy();
            this.cameraFrame = null;
        }
        this.sky?.destroy();
        this.sky = null;
        this.fade?.destroy();
        this.fade = null;

        // configureCamera registers our device with the backbuffer srgb patch
        setBackBufferSrgb(app.graphicsDevice, false);

        // caller cleanup, in reverse registration order
        for (const dispose of this.disposers.reverse()) {
            dispose();
        }
        this.disposers.length = 0;

        // the first-frame globals, only if they are ours: a later instance may own them
        if (window.app === app) {
            delete window.app;
            delete window.scrubTo;
            delete window.captureFrame;
            delete window.animationDuration;
        }

        // The engine's destroy releases its own resources but leaves the underlying handle to
        // the garbage collector: the WebGL context is nulled, not lost, and the WebGPU device
        // is not destroyed. Browsers cap live WebGL contexts at around 16, so release both
        // explicitly once the engine is done with them. The canvas cannot host another
        // context type anyway. The engine's device-lost handler ignores a `destroyed` reason.
        const handles = app.graphicsDevice as unknown as {
            gl?: WebGL2RenderingContext | null;
            wgpu?: { destroy(): void } | null;
        };
        const gl = handles.gl ?? null;
        const wgpu = handles.wgpu ?? null;

        // entities (including the annotation scripts), input, assets, xr, the device and every
        // app event handler
        app.destroy();

        gl?.getExtension('WEBGL_lose_context')?.loseContext();
        wgpu?.destroy();

        this.global.root.remove();
    }

    /**
     * Applies a settings document: compares it with the last one applied and updates what
     * changed. Scene-wide sections re-apply whole; nodes and each element array are compared by
     * index, and "changed" is a reference check, so hosts pass immutable updates. Startup calls it
     * once, so loading and live editing share one path.
     *
     * @param next - A valid v3 document.
     * @param first - Whether this is the startup call, which applies everything.
     * @param remap - Tables whose entries moved, so their runtime state resets even though their
     * length is unchanged.
     */
    applySettings(next: ExperienceSettings, first = false, remap: { animations?: boolean } = {}) {
        // a relative url the viewer has no base for: nothing is applied
        this.resolveAsset.check(next);
        const prev = first ? null : this.settings;
        this.settings = next;
        this.global.settings = next;
        const { app } = this.global;

        // the fade is a CameraFrame effect, so a document starting or ending fading reconfigures
        if (
            !prev ||
            prev.rendering !== next.rendering ||
            prev.looks !== next.looks ||
            prev.background !== next.background ||
            usesFade(next) !== this.fades
        ) {
            this.configureCamera(next);
            this.applySkybox(next.background.skybox);
        }

        const nodesChanged = !prev || prev.nodes !== next.nodes;
        if (nodesChanged) this.graph.setNodes(next.nodes);
        if (nodesChanged && prev) this.applyEditHidden();

        const prevElements = prev?.elements;
        const elements = next.elements;
        const splatsChanged = !prev || prevElements?.splat !== elements?.splat || prev.assets !== next.assets;
        if (splatsChanged) this.syncSplats();
        if (nodesChanged || splatsChanged) this.placeSplats();
        // an edit switching a splat's visibility plays its transition
        if (prevElements?.splat && prevElements.splat !== elements?.splat) {
            elements?.splat?.forEach((splat, index) => {
                const was = prevElements.splat?.[index];
                const on = was?.visible ?? true;
                if (!was || on === (splat.visible ?? true)) return;
                // from where the previous document had it, unless something switched it since
                if (!this.visibility.has(index)) {
                    this.visibility.set(index, { on, from: on ? 1 : 0, since: Infinity, clocked: false });
                }
                this.switchVisible(index, splat.visible ?? true);
            });
        }

        if (
            prev &&
            this.cameraManager &&
            // while editing, the view is the tool's; playing starts from the start camera
            !this.editing &&
            (nodesChanged ||
                prevElements?.camera !== elements?.camera ||
                prevElements?.annotation !== elements?.annotation ||
                prev.start?.camera !== next.start?.camera)
        ) {
            // the annotations reordered: whose view the camera arrived at is lost
            if ((prevElements?.annotation?.length ?? 0) !== (elements?.annotation?.length ?? 0)) {
                this.viewedAnnotation = null;
            }
            const cameras = elements?.camera ?? [];
            const reordered = (prevElements?.camera?.length ?? 0) !== cameras.length;
            if (reordered || (this.liveCamera ?? 0) >= cameras.length) {
                // the live camera's entry moved or went: the start camera becomes live
                this.fading = null;
                this.goLive(next.start?.camera ?? null, null);
            } else {
                // a property edit: the view stays where it is, and the live camera's controls
                // and home update in place. A new `start` applies when the experience starts
                this.cameraManager.updateCamera(this.liveOf(this.liveCamera));
            }
        }
        if (prevElements?.camera !== elements?.camera) this.listCameras();

        // the annotations edited: the hotspots show them anew. Added, removed or reordered, the
        // selection clears, as the entries' runtime state does. A node edit leaves them: each
        // hotspot rides its node's entity, which the node keeps, unless nodes come or go
        if (prev && (prevElements?.annotation !== elements?.annotation || prev.nodes.length !== next.nodes.length)) {
            if ((prevElements?.annotation?.length ?? 0) !== (elements?.annotation?.length ?? 0)) {
                this.global.state.selectedAnnotation = null;
            }
            this.global.events.fire('annotations:changed');
        }

        // volumes added or removed: which the camera is in starts over, as entries' runtime state does
        if ((prevElements?.volume?.length ?? 0) !== (elements?.volume?.length ?? 0)) this.volumesInside.clear();
        // the effects, and the volumes they act in
        if (!prev || prevElements?.effect !== elements?.effect || prevElements?.volume !== elements?.volume) {
            this.modifiers.setEffects(elements?.effect ?? [], elements?.volume ?? []);
        }

        // the collision: loaded again when the file it comes from changes
        if (!prev || prevElements?.collision !== elements?.collision || prev.assets !== next.assets) {
            this.syncCollision(next, !prev);
        }

        // the sounds, and the nodes that place and scale them
        if (!prev || prevElements?.sound !== elements?.sound || prev.assets !== next.assets || nodesChanged) {
            this.sounds.apply(next);
        }

        // the meshes, and the nodes that place them
        if (!prev || prevElements?.mesh !== elements?.mesh || prev.assets !== next.assets || nodesChanged) {
            this.meshes.apply(next);
        }

        // a generated animation follows its camera's node too
        const generated = next.animations?.some((a) => !a.tracks.every(isKeyed));
        if (
            !prev ||
            prev.animations !== next.animations ||
            prevElements?.camera !== elements?.camera ||
            (generated && nodesChanged) ||
            (nodesChanged && this.lookedAt(prev).join() !== this.lookedAt(next).join())
        ) {
            const animations = next.animations ?? [];
            const reset = !prev || remap.animations || (prev.animations?.length ?? 0) !== animations.length;
            this.player.setAnimations(this.played(next), reset, this.cameraNodes(), this.lookedAt());
            this.syncTimeline(reset ? this.firstTimeline(next) : undefined);
            // a previewed animation's values go back to the document's, for the tool to preview again
            if (this.previewing !== null) this.restoreValues();
        }

        app.renderNextFrame = true;
    }

    // The collision a document asks for: the host's override in place of the document's own while
    // that is the one it started with
    private collisionSource(next: ExperienceSettings, first: boolean) {
        const collision = next.elements?.collision?.[0];
        const asset = collision
            ? 'mesh' in collision
                ? next.assets.mesh?.[collision.mesh]
                : next.assets.voxel?.[collision.voxel]
            : undefined;
        const own: CollisionSource | null = collision && asset ? { url: asset.url, mesh: 'mesh' in collision } : null;
        if (first) this.startCollision = own;
        const unchanged = sourceKey(own) === sourceKey(this.startCollision);
        return this.collisionOverride && unchanged ? this.collisionOverride : own;
    }

    // Loads the document's collision when it's a different file from the one loaded (or loading),
    // first detaching that one; a load another has replaced meanwhile is dropped
    private syncCollision(next: ExperienceSettings, first: boolean) {
        const source = this.collisionSource(next, first);
        const key = sourceKey(source);
        if (key === this.collisionKey) return;
        this.collisionKey = key;
        this.detachCollision();
        if (!source) return;
        const { app } = this.global;
        this.resolveAsset
            .resolve(source.url)
            .then((url) => (source.mesh ? MeshCollision.fromGlb(app, url) : (loadVoxelCollision(url) as Promise<Collision>)))
            .then(
                (collision) => {
                    if (this.destroyed || this.collisionKey !== key) return;
                    this.collisionReady = collision;
                    this.attachCollision?.(collision);
                },
                (err: Error) => {
                    if (this.collisionKey === key) console.warn(`Failed to load ${source.mesh ? 'mesh collision' : 'voxel data'}:`, err);
                }
            );
    }

    // Takes the collision out of everything that uses it: walking needs it, so a camera walking
    // goes back to the mode it walked from
    private detachCollision() {
        this.collisionReady = null;
        if (!this.collision) return;
        const { app, events, state } = this.global;
        if (state.cameraMode === 'walk') events.fire('inputEvent', 'exitWalk');
        this.collision = null;
        if (this.inputController) this.inputController.collision = null;
        this.cameraManager?.setCollision(null);
        this.xr.setCollision(null);
        if (this.navCursor) this.navCursor.collision = null;
        for (const off of this.collisionOff.splice(0)) off();
        this.voxelOverlay?.destroy();
        this.voxelOverlay = null;
        this.meshOverlay?.destroy();
        this.meshOverlay = null;
        state.hasCollision = false;
        state.hasCollisionOverlay = false;
        state.walkAllowed = false;
        app.renderNextFrame = true;
    }

    /** The live camera's index in `elements.camera`, or null for none. */
    private liveCamera: number | null = null;

    /** The annotation whose view the live camera arrived at, or null for its home. */
    private viewedAnnotation: number | null = null;

    // Changes the live camera, the frame easing from its fade and look over `duration` seconds
    private setLive(index: number | null, duration = 0) {
        if (index === this.liveCamera) return;
        // the locked camera the view leaves, which Play goes back to
        const left = this.liveCamera === null ? undefined : this.settings.elements?.camera?.[this.liveCamera];
        if (left && isLocked(left)) this.lastLocked = this.liveCamera;
        const ease = !!this.cameraManager && this.global.state.loaded && duration > 0;
        this.blendFrom = ease ? { camera: this.liveCamera, fade: this.fadeShown(), elapsed: 0, duration } : null;
        this.liveCamera = index;
        this.global.state.liveCamera = index;
    }

    // The listed cameras, for the picker
    private listCameras() {
        this.global.state.listedCameras = (this.settings.elements?.camera ?? []).flatMap((camera, index) =>
            camera.listed ? [{ index, name: elementName(this.settings, camera) ?? '' }] : []
        );
    }

    // A camera as the camera manager takes it live: one the user moves is its own home; a locked
    // one hands over to its takeover's, or none
    private liveOf(index: number | null): LiveCamera {
        const camera = index === null ? undefined : this.settings.elements?.camera?.[index];
        if (!camera) return { home: null, locked: false };
        if (!isLocked(camera)) return { home: this.resolveCamera(index), locked: false, view: this.annotationView(index) };
        const takeover = camera.controls?.takeover;
        return { home: takeover === undefined ? null : this.resolveCamera(takeover), locked: true };
    }

    // The camera that frames an annotation: the one it names (its own, else the scene's), else
    // `live`, the live camera, where the visitor moves it; undefined for none, when it shows in place
    private framing(annotation: Annotation, live: number | null = this.fading?.camera ?? this.liveCamera) {
        const named = annotationCamera(this.settings, annotation);
        if (named !== undefined) return named;
        const camera = live === null ? undefined : this.settings.elements?.camera?.[live];
        return camera && !isLocked(camera) ? live : undefined;
    }

    // The view the annotation lent camera `index`, in world space: undefined for its home
    private annotationView(index: number): LiveCamera['view'] {
        const annotation =
            this.viewedAnnotation === null ? undefined : this.settings.elements?.annotation?.[this.viewedAnnotation];
        if (!annotation?.view || this.framing(annotation, index) !== index) return undefined;
        const transform = this.graph.entity(annotation.node).getWorldTransform();
        const { position, target, fov } = annotation.view;
        return {
            position: transform.transformPoint(new Vec3(position[0], position[1], position[2])),
            target: transform.transformPoint(new Vec3(target[0], target[1], target[2])),
            fov: fov ?? this.settings.elements.camera[index].fov
        };
    }

    // A document camera in world space, at its node, looking at its focus point; null when the
    // document has none
    private resolveCamera(index: number): HomeCamera | null {
        const camera = this.settings.elements?.camera?.[index];
        if (!camera) return null;
        const { position, target } = this.cameraPlace(camera);
        const bounds = camera.controls?.bounds;
        const volume = bounds === undefined ? undefined : this.settings.elements?.volume?.[bounds];
        return {
            position,
            target,
            fov: camera.fov,
            controls: camera.controls,
            bound: volume ? (point, level) => this.keepInside(volume, point, level) : undefined
        };
    }

    // A volume's signed distance at a world point: the least of its shapes', each in its node's
    // space, scaled to world units
    private volumeDistance(volume: Volume, point: Vec3) {
        let distance = Infinity;
        for (const shape of volume.shapes) {
            inverse.copy(this.graph.entity(shape.node).getWorldTransform()).invert();
            inverse.transformPoint(point, local);
            const d = shapeDistance(shape, local.x, local.y, local.z) * this.graph.worldScale(shape.node);
            distance = Math.min(distance, d);
        }
        return distance;
    }

    // Moves a world point outside a volume back to its surface, down the slope of its distance so
    // the point slides along the boundary; `level` moves it only horizontally
    private keepInside(volume: Volume, point: Vec3, level: boolean) {
        for (let i = 0; i < 4; i++) {
            const d = this.volumeDistance(volume, point);
            if (!(d > 0) || !Number.isFinite(d)) return;
            const h = Math.max(1e-4, d * 1e-3);
            const slope = (axis: 'x' | 'y' | 'z') => {
                const v = point[axis];
                point[axis] = v + h;
                const above = this.volumeDistance(volume, point);
                point[axis] = v - h;
                const below = this.volumeDistance(volume, point);
                point[axis] = v;
                return (above - below) / (2 * h);
            };
            gradient.set(slope('x'), level ? 0 : slope('y'), slope('z'));
            const length = gradient.length();
            if (length < 1e-9) return;
            point.sub(gradient.mulScalar(d / length / length));
        }
    }

    // Where a camera's node puts it in world space, the point it looks at (the node its node looks
    // at, else `focus` ahead along the node's -Z), and its roll about the view
    private cameraPlace(camera: SceneCamera) {
        const { node } = camera;
        const position = this.graph.worldPosition(node);
        const looked = this.settings.nodes[node]?.lookAt?.node;
        const target =
            looked !== undefined
                ? this.graph.worldPosition(looked)
                : new Vec3()
                      .copy(this.graph.entity(node).forward)
                      .mulScalar((camera.focus ?? 1) * this.graph.worldScale(node))
                      .add(position);
        return { position, target, roll: this.graph.roll(node) };
    }

    // What the live camera's node looks at, in world space, and its roll; null for none, or while
    // a tool edits, its view free of the experience's cameras
    private liveAim() {
        const camera = this.liveCamera === null ? undefined : this.settings.elements?.camera?.[this.liveCamera];
        const looked = camera && this.settings.nodes[camera.node]?.lookAt?.node;
        if (this.editing || !camera || looked === undefined) return null;
        return { target: this.graph.worldPosition(looked), roll: this.graph.roll(camera.node) };
    }

    // The live camera's pose in world space, which the view follows while it's locked
    private livePose(): ViewPose | null {
        const index = this.liveCamera;
        const camera = index === null ? undefined : this.settings.elements?.camera?.[index];
        if (index === null || !camera) return null;
        return { ...this.cameraPlace(camera), fov: this.cameraFov(index) };
    }

    // Values an animation writes
    private writeValue(target: TrackTarget, name: string, value: number[]) {
        if ('splat' in target) {
            const loaded = this.splats[target.splat]?.loaded;
            if (name === 'time') {
                loaded?.sequence?.setTime(value[0]);
            } else if (name === 'visible') {
                this.switchVisible(target.splat, value[0] >= 0.5, value[1]);
            }
        } else if ('node' in target) {
            this.graph.setAnimated(target.node, name, value);
        } else if ('effect' in target && name === 'enabled') {
            this.modifiers.setEnabled(target.effect, value[0] >= 0.5);
        } else if ('sound' in target) {
            this.sounds.setAnimated(target.sound, name, value[0]);
        } else if ('camera' in target && name === 'fade') {
            this.animatedFade.set(target.camera, value[0]);
        } else if ('camera' in target && name === 'fov') {
            this.animatedFov.set(target.camera, value[0]);
        } else if ('setting' in target) {
            if (target.setting === 'background.skybox') {
                this.animatedSky[name as keyof SkyValues] = value[0];
                this.applySkyValues(this.settings.background.skybox);
            } else if (target.setting === 'rendering.fog' && name === 'distance') {
                this.animatedFogDistance = value[0];
                this.applyFog();
            }
        }
    }

    // A value as the scene shows it now, for a `set` to move from; null for one the viewer
    // doesn't apply or that switches (an effect's `enabled`), which a `set` then jumps to
    private readValue(target: TrackTarget, name: string): number[] | null {
        if ('splat' in target) {
            const sequence = this.splats[target.splat]?.loaded?.sequence;
            return name === 'time' && sequence ? [sequence.time] : null;
        }
        if ('node' in target) return this.graph.animatedValue(target.node, name);
        if ('sound' in target) {
            const value = this.sounds.value(target.sound, name);
            return value === null ? null : [value];
        }
        if ('camera' in target) {
            if (name === 'fade') return [this.cameraFade(target.camera)];
            return name === 'fov' ? [this.cameraFov(target.camera)] : null;
        }
        if ('setting' in target) {
            if (target.setting === 'background.skybox' && name in SKY_DEFAULTS) {
                const key = name as keyof SkyValues;
                const skybox = this.settings.background.skybox as SkyValues | undefined;
                return [this.animatedSky[key] ?? skybox?.[key] ?? SKY_DEFAULTS[key]];
            }
            if (target.setting === 'rendering.fog' && name === 'distance') {
                const distance = this.animatedFogDistance ?? this.settings.rendering.fog?.distance;
                return distance === undefined ? null : [distance];
            }
        }
        return null;
    }

    // A load for each splat element: an element whose asset changed loads its new one, and a
    // removed element's splat goes. Started before the old ones are let go, so a file that moves
    // from one element to another stays loaded
    private syncSplats() {
        const elements = this.settings.elements?.splat ?? [];
        const assets = this.settings.assets.gsplat ?? [];
        const old: SplatSlot[] = [];
        elements.forEach((element, index) => {
            const asset = assets[element.gsplat];
            const key = asset ? `${asset.format}:${asset.url}` : '';
            const slot = this.splats[index] as SplatSlot | undefined;
            if (slot?.key === key) return;
            if (slot) old.push(slot);
            this.splats[index] = this.startSplat(key, asset);
        });
        old.push(...this.splats.splice(elements.length));
        for (const slot of old) {
            slot.released = true;
            if (slot.loaded?.sequence && slot.loaded.sequence === this.sequence) {
                this.sequence = this.splats.find((s) => s.loaded?.sequence?.animated)?.loaded?.sequence ?? null;
            }
            slot.loaded?.release();
            slot.loaded = null;
        }
        if (old.length && this.splatsLanded) this.updateBounds();
    }

    // Starts loading an element's splat; an element naming no asset loads nothing
    private startSplat(key: string, asset: GsplatAsset | undefined): SplatSlot {
        const slot: SplatSlot = { key, load: Promise.resolve(null), loaded: null, progress: 0, released: false };
        if (!asset) return slot;
        const { state } = this.global;
        const onProgress = (progress: number) => {
            slot.progress = progress;
            // the loads the scene opens with share the bar
            if (this.splatsLanded) return;
            const opening = this.splats.filter((s) => s.key);
            state.progress = Math.trunc(opening.reduce((sum, s) => sum + s.progress, 0) / opening.length);
        };
        slot.load = this.loadSplat(asset, onProgress).then(
            (loaded): SplatLoad | null => {
                if (this.destroyed) return null;
                if (slot.released) {
                    loaded.release();
                    return null;
                }
                slot.loaded = loaded;
                this.splatLoaded(loaded);
                return loaded;
            },
            (err: Error): null => {
                if (!this.destroyed) console.warn('Failed to load the splat:', err.message);
                return null;
            }
        );
        return slot;
    }

    // A splat just loaded joins its node. Before the reveal it streams its coarsest level first,
    // for the fastest reveal: the octree starts streaming on the first frame after the component
    // is created, and already-requested files are never cancelled, so this runs as a microtask of
    // the load, before any frame renders it unclamped. After the reveal it takes the quality
    // settings and the scene's bounds grow to hold it
    private splatLoaded(loaded: SplatLoad) {
        const { config } = this.global;
        // a sequence plays only through a splat `time` track; with none it shows its first frame
        if (loaded.sequence?.animated) {
            loaded.sequence.paused = true;
            this.sequence ??= loaded.sequence;
        }
        this.placeSplats();
        if (!this.splatsLanded) {
            if (!config.fullload) {
                const component = loaded.entity.gsplat as GSplatComponent;
                const lodLevels = (component.resource as GSplatOctreeResourceLike | null)?.octree?.lodLevels;
                if (lodLevels) component.lodRangeMax = component.lodRangeMin = lodLevels - 1;
            }
            return;
        }
        this.applyPerfSettings?.();
        this.global.app.renderNextFrame = true;
    }

    // Each loaded splat entity under its node, as far as its transition shows it
    private placeSplats() {
        const elements = this.settings.elements?.splat ?? [];
        this.splats.forEach((slot, index) => {
            const entity = slot.loaded?.entity;
            const splat = elements[index];
            if (!entity || !splat) return;
            const node = this.graph.entity(splat.node);
            if (entity.parent !== node) {
                // the format's own orientation stays on the splat's entity, below its node
                entity.parent?.removeChild(entity);
                node.addChild(entity);
            }
            this.showSplat(index);
        });
        if (this.splatsLanded) this.updateBounds();
    }

    // A splat as far as its transition shows it: hidden (no cost) when not at all, a fade scaling
    // its gaussians' alpha, and partway through another transition, its gaussians shown as far as
    // the transition has got
    private showSplat(index: number) {
        const element = this.settings.elements?.splat?.[index];
        const shown = this.shown(index);
        const transition = element?.transition ?? DEFAULT_SPLAT_TRANSITION;
        const entity = this.splats[index]?.loaded?.entity ?? null;
        const partway = shown > 0 && shown < 1 && transition.type !== 'fade';
        // a tool hiding the splats while editing hides them too, once the scene has loaded
        const hidden = this.editing && this.global.state.loaded && this.editHidden.splats;
        if (entity) entity.enabled = shown > 0 && !hidden;
        const component = entity?.gsplat ?? null;
        this.modifiers.setOpacity(index, partway ? 1 : shown, component);
        this.modifiers.setTransition(
            index,
            partway && entity ? this.transitionState(transition, shown, entity) : null,
            component
        );
    }

    // How far a splat's transition shows it, 0 to 1
    private shown(index: number) {
        const element = this.settings.elements?.splat?.[index];
        const state = this.visibility.get(index);
        if (!state) return element?.visible === false ? 0 : 1;
        const { duration } = element?.transition ?? DEFAULT_SPLAT_TRANSITION;
        if (!(duration > 0)) return state.on ? 1 : 0;
        const p = state.from + ((state.on ? 1 : -1) * state.since) / duration;
        return Math.max(0, Math.min(1, p));
    }

    // Switches a splat's visibility, its transition turning back from where it is. A track gives
    // the seconds since it switched, so a seek shows the moment its clock is at; otherwise it runs
    // from now on the frame clock. A track that switched before the viewer saw it (a seek into a
    // transition) switched from the other state, settled
    private switchVisible(index: number, on: boolean, since?: number) {
        const state = this.visibility.get(index);
        const was = state ? state.on : this.settings.elements?.splat?.[index]?.visible !== false;
        const unseen = since !== undefined && Number.isFinite(since) && !(state && Number.isFinite(state.since));
        if (state && on === was && !unseen) {
            if (since !== undefined) {
                state.since = since;
                state.clocked = false;
            }
        } else {
            const switched = on !== was || unseen;
            this.visibility.set(index, {
                on,
                from: on === was ? (on ? 0 : 1) : this.shown(index),
                since: switched ? (since ?? 0) : Infinity,
                clocked: since === undefined
            });
        }
        this.showSplat(index);
        this.global.app.renderNextFrame = true;
    }

    // The transitions the frame clock runs, moved on; a splat whose transition moved shown anew
    private advanceVisibility(deltaTime: number) {
        this.visibility.forEach((state, index) => {
            if (!state.clocked) return;
            const before = this.shown(index);
            state.since += deltaTime;
            if (this.shown(index) === before) return;
            this.showSplat(index);
            this.global.app.renderNextFrame = true;
        });
    }

    // A transition partway through, in world units. A reveal's front grows from its point (the
    // splat's centre by default) past the farthest corner of its bounds; the shader jitters each
    // gaussian's distance by up to a quarter of the softness, which the front's ends allow for
    private transitionState(transition: SplatTransition, shown: number, entity: Entity): SplatTransitionState {
        const aabb = entity.gsplat?.customAabb;
        if (aabb) {
            box.setFromTransformedAabb(aabb, entity.getWorldTransform());
        } else {
            box.center.copy(entity.getPosition());
            box.halfExtents.set(0, 0, 0);
        }
        const radius = box.halfExtents.length();
        if (transition.type === 'dissolve') {
            // gaussians one by one thin a splat as alpha does, near solid until few are left, so
            // the share shown bends as a fade's alpha does; patches cover area as they come
            const grain = transition.grain ?? 0;
            return { type: 'dissolve', progress: grain ? shown : fadeScale(shown), origin: [0, 0, 0], length: grain * radius };
        }
        if (transition.type === 'scatter') {
            return { type: 'scatter', progress: shown, origin: [0, 0, 0], length: (transition.distance ?? 0.5) * radius };
        }
        const origin = transition.from === undefined ? box.center : this.graph.worldPosition(transition.from);
        const { center, halfExtents } = box;
        let reach = 0;
        for (let corner = 0; corner < 8; corner++) {
            const x = center.x + (corner & 1 ? 1 : -1) * halfExtents.x - origin.x;
            const y = center.y + (corner & 2 ? 1 : -1) * halfExtents.y - origin.y;
            const z = center.z + (corner & 4 ? 1 : -1) * halfExtents.z - origin.z;
            reach = Math.max(reach, Math.hypot(x, y, z));
        }
        const softness = Math.max((transition.softness ?? 0.2) * reach, 1e-3);
        return {
            type: 'reveal',
            progress: shown * (reach + 1.5 * softness) - 0.25 * softness,
            origin: [origin.x, origin.y, origin.z],
            length: softness
        };
    }

    /**
     * A splat element's entity, once its splat has loaded; else null.
     *
     * @param index - Index into `elements.splat`.
     * @returns The entity, under its node.
     */
    splatEntity(index: number): Entity | null {
        return this.splats[index]?.loaded?.entity ?? null;
    }

    /**
     * A splat element's sequence, once loaded, when it has more than one frame (whether or not
     * this device plays it); else null.
     *
     * @param index - Index into `elements.splat`.
     * @returns Its length in seconds and its frame rate.
     */
    splatSequence(index: number): { duration: number; frameRate: number } | null {
        const sequence = this.splats[index]?.loaded?.sequence;
        return sequence && sequence.frames > 1 ? { duration: sequence.duration, frameRate: sequence.frameRate } : null;
    }

    // The loaded splats' gsplat components
    private splatComponents(): GSplatComponent[] {
        return this.splats.flatMap((slot) => (slot.loaded?.entity.gsplat ? [slot.loaded.entity.gsplat] : []));
    }

    // The scene's bounds: every loaded splat's, hidden ones included, in world space. Unchanged
    // when no splat has bounds
    private updateBounds() {
        let found = false;
        for (const slot of this.splats) {
            const entity = slot.loaded?.entity;
            const aabb = entity?.gsplat?.customAabb;
            if (!entity || !aabb) continue;
            box.setFromTransformedAabb(aabb, entity.getWorldTransform());
            if (found) this.sceneBound.add(box);
            else this.sceneBound.copy(box);
            found = true;
        }
        if (!found) return;
        const { center, halfExtents } = this.sceneBound;
        const next: SceneBounds = {
            center: [center.x, center.y, center.z],
            halfExtents: [halfExtents.x, halfExtents.y, halfExtents.z]
        };
        const prev = this.sceneBounds;
        const same = prev && [...prev.center, ...prev.halfExtents].every((v, i) => v === [...next.center, ...next.halfExtents][i]);
        if (!same) this.sceneBounds = next;
    }

    // The timeline's selection and what the playback controls show for it. `select` picks the
    // selection; undefined keeps it if it is still a controllable animation
    // The animation the timeline shows first: the first controllable animation that plays on
    // start, else the first controllable one, so the animations' order chooses; null with none
    private firstTimeline(settings: ExperienceSettings) {
        const animations = settings.animations ?? [];
        const { start } = settings;
        const playing = (start?.animations ?? []).filter((i) => animations[i]?.controllable);
        if (playing.length) return Math.min(...playing);
        const first = animations.findIndex((a) => a.controllable);
        return first >= 0 ? first : null;
    }

    private syncTimeline(select?: number | null) {
        const { state } = this.global;
        const animations = this.settings.animations ?? [];
        const listed = animations
            .map((animation, index) => ({ index, name: animation.name ?? '', controllable: animation.controllable }))
            .filter((a) => a.controllable)
            .map(({ index, name }) => ({ index, name }));
        state.timelineAnimations = listed;
        let index = select === undefined ? state.timelineAnimation : select;
        if (index !== null && !animations[index]?.controllable) index = null;
        state.timelineAnimation = index;
        state.hasAnimation = index !== null;
        // an animation that doesn't drive the view plays in every camera mode, as a sequence did
        state.hasSequence = index !== null && !this.player.drivesView(index);
        state.animationDuration = index === null ? 0 : animations[index].duration;
        state.animationTime = index === null ? 0 : this.player.time(index);
        state.animationPaused = index === null || this.player.isPaused(index);
    }

    // The background's skybox: an equirectangular image, the dynamic sky, or none
    private applySkybox(skybox: Skybox | undefined) {
        const { app, config } = this.global;
        const { scene } = app;

        if (skybox?.type === 'image') {
            // the bootstrap's skybox url overrides the document's, when present
            const asset = this.settings.assets.image?.[skybox.image];
            const source = config.skyboxUrl ?? asset?.url;
            if (source) {
                const load = this.resolveAsset.resolve(source).then((url) => {
                    this.skyboxUrl = url;
                    let texture = this.skyboxTextures.get(url);
                    if (!texture) {
                        texture = this.loadSkybox(url);
                        this.skyboxTextures.set(url, texture);
                    }
                    return texture.then((resource) => {
                        if (this.destroyed || this.skyboxUrl !== url) return;
                        scene.envAtlas = resource;
                        app.renderNextFrame = true;
                    });
                });
                // the reveal waits for the first skybox; a failure shows the background colour
                if (this.skyboxReady === initialSkyboxReady) {
                    this.skyboxReady = load.catch((): void => undefined);
                }
            }
        } else {
            this.skyboxUrl = null;
            scene.envAtlas = null;
        }
        this.applySkyValues(skybox);
    }

    // Rotation, brightness, contrast and the dynamic sky's own values, with any animated over them
    private applySkyValues(skybox: Skybox | undefined) {
        const { app } = this.global;
        const values = { ...skybox, ...this.animatedSky } as DynamicSkybox;
        const rotation = values.rotation ?? 0;
        const brightness = values.brightness ?? 1;
        app.graphicsDevice.scope.resolve(SKY_CONTRAST_UNIFORM).setValue(values.contrast ?? 1);

        if (skybox?.type === 'image') {
            app.scene.skyboxRotation = new Quat().setFromEulerAngles(0, rotation, 0);
            app.scene.skyboxIntensity = brightness;
        } else if (skybox?.type === 'dynamic' && this.sky) {
            const { sky } = this;
            const sun = sunPosition(values.timeOfDay ?? 12);
            sky.azimuth = sun.azimuth;
            sky.elevation = sun.elevation;
            sky.rotation = rotation;
            sky.luminance = brightness;
            sky.cloudType = cloudTypes[values.clouds ?? 'none'];
            sky.cloudCoverage = values.cloudCoverage ?? 0.45;
            this.cameraFrame?.update();
        }
        app.renderNextFrame = true;
    }

    // Exponential fog, 95% opaque at `distance` world units, or none
    private applyFog() {
        const { fog } = this.settings.rendering;
        const sceneFog = this.global.app.scene.fog;
        if (fog && fog.enabled !== false) {
            const distance = this.animatedFogDistance ?? fog.distance;
            sceneFog.type = FOG_EXP;
            sceneFog.density = 3 / distance;
            sceneFog.color = new Color(fog.color[0], fog.color[1], fog.color[2]);
        } else {
            sceneFog.type = FOG_NONE;
        }
        this.global.app.renderNextFrame = true;
    }

    private loadSkybox(url: string) {
        const { app } = this.global;
        return new Promise<Texture | null>((resolve) => {
            const asset = new Asset(
                'skybox',
                'texture',
                { url },
                {
                    type: 'rgbp',
                    mipmaps: false,
                    addressu: 'repeat',
                    addressv: 'clamp'
                }
            );
            asset.on('load', () => resolve(asset.resource as Texture));
            // continue without a skybox if it fails (CORS, 404)
            asset.on('error', (err) => {
                console.warn('Failed to load skybox:', err);
                resolve(null);
            });
            app.assets.add(asset);
            app.assets.load(asset);
        });
    }

    // configure camera based on application mode and post process settings
    configureCamera(settings: ExperienceSettings) {
        const { global } = this;
        const { app, config, camera, state } = global;
        const { rendering, background } = settings;

        // hpr override takes precedence over settings.highPrecisionRendering
        const highPrecisionRendering = config.hpr ?? rendering.highPrecisionRendering;

        // any look with an effect has CameraFrame on for the document, so moving between cameras
        // never rebuilds it
        const postFxRequested =
            !config.nofx &&
            (settings.looks.some((look) => anyPostEffectEnabled(look.postEffects)) || highPrecisionRendering);

        // the dynamic sky and the camera fade are camera frame effects, so they need one even with
        // post effects off
        const dynamicSky = background.skybox?.type === 'dynamic';
        this.fades = usesFade(settings);

        // CameraFrame has no XR path, so post effects, the dynamic sky and the fade are off for the
        // session
        const enableCameraFrame = state.xrMode === null && (postFxRequested || dynamicSky || this.fades);

        if (enableCameraFrame) {
            // create instance
            if (!this.cameraFrame) {
                this.cameraFrame = new CameraFrame(app, camera.camera);
            }

            const { cameraFrame } = this;
            cameraFrame.enabled = true;
            cameraFrame.rendering.renderFormats = highPrecisionRendering
                ? [PIXELFORMAT_RGBA16F, PIXELFORMAT_RGBA32F]
                : [];

            if (dynamicSky) {
                if (!this.sky) {
                    this.sky = new DynamicSkyEffect(app.graphicsDevice);
                    // clouds hold still, so on-demand rendering and captures stay deterministic, and
                    // no haze: it would leave the splats unfogged
                    this.sky.windSpeed = 0;
                    this.sky.haze = false;
                    // the sky's chunks are registered by its constructor: patch contrast in after
                    const glsl = ShaderChunks.get(app.graphicsDevice, 'glsl');
                    const wgsl = ShaderChunks.get(app.graphicsDevice, 'wgsl');
                    glsl.set(
                        'dynamicSkyPS',
                        skyContrastGlsl +
                            patchChunk(
                                glsl.get('dynamicSkyPS'),
                                'linear = min(linear, vec3(6000.0));',
                                'linear = sseSkyContrast(min(linear, vec3(6000.0)));',
                                'glsl dynamicSkyPS contrast'
                            )
                    );
                    wgsl.set(
                        'dynamicSkyPS',
                        skyContrastWgsl +
                            patchChunk(
                                wgsl.get('dynamicSkyPS'),
                                'linear = min(linear, vec3f(6000.0));',
                                'linear = sseSkyContrast(min(linear, vec3f(6000.0)));',
                                'wgsl dynamicSkyPS contrast'
                            )
                    );
                }
                if (!cameraFrame.effects.includes(this.sky)) cameraFrame.addEffect(this.sky);
            } else if (this.sky && cameraFrame.effects.includes(this.sky)) {
                cameraFrame.removeEffect(this.sky);
            }
            if (this.fades) {
                this.fade ??= new CameraFadeEffect(app.graphicsDevice);
                if (!cameraFrame.effects.includes(this.fade)) cameraFrame.addEffect(this.fade);
            } else if (this.fade && cameraFrame.effects.includes(this.fade)) {
                cameraFrame.removeEffect(this.fade);
            }
            cameraFrame.update();

            // force gsplat shader to write gamma-space colors (fogged in linear space)
            ShaderChunks.get(app.graphicsDevice, 'glsl').set('gsplatOutputVS', gammaChunkGlsl);
            ShaderChunks.get(app.graphicsDevice, 'wgsl').set('gsplatOutputVS', gammaChunkWgsl);

            // force skybox shader to write gamma-space colors (inline pow replaces the
            // gammaCorrectOutput call which is a no-op under CameraFrame's GAMMA_NONE)
            ShaderChunks.get(app.graphicsDevice, 'glsl').set(
                'skyboxPS',
                patchChunk(
                    this.origChunks.glsl.skyboxPS,
                    'gammaCorrectOutput(toneMap(processEnvironment(sseSkyContrast(linear))))',
                    'pow(toneMap(processEnvironment(sseSkyContrast(linear))) + 0.0000001, vec3(1.0 / 2.2))',
                    'glsl skyboxPS gamma override'
                )
            );
            ShaderChunks.get(app.graphicsDevice, 'wgsl').set(
                'skyboxPS',
                patchChunk(
                    this.origChunks.wgsl.skyboxPS,
                    'gammaCorrectOutput(toneMap(processEnvironment(sseSkyContrast(linear))))',
                    'pow(toneMap(processEnvironment(sseSkyContrast(linear))) + 0.0000001, vec3f(1.0 / 2.2))',
                    'wgsl skyboxPS gamma override'
                )
            );

            // ensure the final compose blit doesn't perform linear->gamma conversion.
            setBackBufferSrgb(app.graphicsDevice, true);

            camera.camera.clearColor = new Color(background.color);
        } else {
            // no post effects needed, destroy camera frame if it exists
            if (this.cameraFrame) {
                this.cameraFrame.destroy();
                this.cameraFrame = null;
            }

            // restore shader chunks to engine defaults, or with fog the engine's transform with a
            // fog the stochastic renderer's compose can run
            const fog = !!rendering.fog;
            ShaderChunks.get(app.graphicsDevice, 'glsl').set(
                'gsplatOutputVS',
                fog ? fogChunkGlsl : this.origChunks.glsl.gsplatOutputVS
            );
            ShaderChunks.get(app.graphicsDevice, 'wgsl').set(
                'gsplatOutputVS',
                fog ? fogChunkWgsl : this.origChunks.wgsl.gsplatOutputVS
            );
            ShaderChunks.get(app.graphicsDevice, 'glsl').set('skyboxPS', this.origChunks.glsl.skyboxPS);
            ShaderChunks.get(app.graphicsDevice, 'wgsl').set('skyboxPS', this.origChunks.wgsl.skyboxPS);

            // restore original isColorBufferSrgb behavior
            setBackBufferSrgb(app.graphicsDevice, false);

            // AR composites the scene over the passthrough view
            camera.camera.clearColor = state.xrMode === 'ar' ? new Color(0, 0, 0, 0) : new Color(background.color);
        }

        // the sky would cover AR's passthrough view entirely, so it is hidden for the session
        const skyLayer = app.scene.layers.getLayerById(LAYERID_SKYBOX);
        if (skyLayer) skyLayer.enabled = state.xrMode !== 'ar';

        this.applyFog();

        // the look shown, now that CameraFrame is on or off
        this.applyLook(this.lookShown());
    }
}

export type { CollisionSource, SplatLoad, SplatLoader };
export { Viewer };
