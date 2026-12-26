import {
    assertObject,
    assertNumber,
    assertString,
    assertBoolean,
    assertEnum,
    assertArray,
    assertNumberArray,
    assertTuple3
} from './validate-utils';

// Draft of the v3 settings format described in docs/experience-settings-v3.md. Not wired into
// importSettings or validateSettings yet.
//
// Everything is referenced by its index in its array, as in glTF; names are optional (`Named`).
// Nodes give spatial layout and grouping. Elements (splat, camera, sound, collision, volume, effect,
// annotation) are grouped by type under `elements`, as assets are, each entry naming the
// node (or volume) that places it. A reference's key names its table: `sound: 1` is
// `elements.sound[1]`, `gsplat: 0` is `assets.gsplat[0]`. Assets are the shared data elements use.

type Vec3 = [number, number, number];

/**
 * Assets, nodes, elements and animations may have a `name`, for display and for hosts addressing
 * them by name. Names need not be unique; a host lookup by name must match exactly one entry.
 */
type Named = {
    name?: string;
};

/**
 * A node's transform relative to its parent. Every field is optional. Rotation is Euler angles
 * in degrees, in the engine's order. Scale is uniform: non-uniform scale distorts gaussians and
 * breaks sphere collision queries.
 */
type Transform = {
    position?: Vec3;
    rotation?: Vec3;
    scale?: number;
};

/** A camera position, look-at point and vertical field of view in degrees, in its node's local space. */
type CameraPose = {
    position: Vec3;
    lookAt: Vec3;
    fov: number;
};

// --- assets ---

/** An asset file. `url` is absolute, a `data:` URI, or relative to the settings' `baseUrl`. */
type Asset = Named & {
    url: string;
};

/** A gaussian splat format. The viewer never infers it from the url. */
type GsplatFormat = 'sog' | 'streamed-sog' | 'ply' | 'spz' | 'lcc2' | 'gsaf';

/** A gaussian splat asset, naming its format. Unknown formats are not loaded, so new ones are additive. */
type GsplatAsset = Asset & {
    format: GsplatFormat;
};

/**
 * Assets grouped by what the data is, not what it is used for, so one asset can serve several
 * elements. An asset is referenced by its index in its table. Assets nothing references are
 * not loaded.
 */
type Assets = {
    /** Gaussian splats. A streamed SOG's `url` names its `lod-meta.json`. */
    gsplat?: GsplatAsset[];
    /** Images. An equirectangular image serves as the skybox. */
    image?: Asset[];
    audio?: Asset[];
    /** Meshes (`.glb`). */
    mesh?: Asset[];
    /** Voxel grids. `url` names the `.voxel.json` (the `.voxel.bin` beside it, same stem) or a `.voxel` bundle. */
    voxel?: Asset[];
};

// --- scene hierarchy ---

/**
 * What a node looks at: `node`, any node but itself and those below it (which turning it would
 * move), whose origin the node's -Z turns to, the parent's +Y up; `roll` (degrees, default 0,
 * animatable) then turns it about its own Z. It takes the place of the node's rotation, so the node
 * has none of its own. Nodes looking at others turn in order, so their turning mustn't loop.
 */
type LookAt = {
    node: number;
    roll?: number;
};

/**
 * A node: spatial layout and grouping only. `children` are indices into `nodes`. Elements name
 * the node that places them.
 */
type SceneNode = Named & {
    transform?: Transform;
    lookAt?: LookAt;
    children?: number[];
};

// --- animation targets ---

/**
 * What a track animates or a `set` action changes: a camera, a splat, a sound, an effect, a node's
 * transform, or a scene-wide setting named by its path in the document (for example
 * `background.skybox` or `rendering.fog`). Each is an index into the array its key names.
 */
type TrackTarget =
    | { camera: number }
    | { splat: number }
    | { sound: number }
    | { effect: number }
    | { node: number }
    | { setting: string };

// --- events and actions ---

/**
 * Something the viewer does when an event fires. Each target is an index into the array named by
 * its key. Unknown actions are ignored, so new ones are additive.
 */
type Action =
    | { action: 'playAnimation'; animation: number }
    | { action: 'stopAnimation'; animation: number }
    | { action: 'playSound'; sound: number }
    | { action: 'stopSound'; sound: number }
    /**
     * Sets values on a target, as a track would, moving to them over `duration` seconds (default
     * 0). A single-number value is a number, a multi-number value an array:
     * `{ action: 'set', target: { node: 1 }, values: { scale: 2 }, duration: 0.5 }`.
     */
    | { action: 'set'; target: TrackTarget; values: Record<string, number | number[]>; duration?: number }
    /** Makes a camera live, arriving by its transition. */
    | { action: 'setCamera'; camera: number }
    | { action: 'selectAnnotation'; annotation: number }
    /**
     * Opens another scene, named by an id the host resolves: the viewer only reports it, as the
     * `action` event, for the host to follow.
     */
    | { action: 'openScene'; scene: string }
    /** Does nothing in the viewer except notify the host, which can wire `name` to anything. */
    | { action: 'custom'; name: string };

/**
 * A source's events: event name to the actions it runs, in order. Each source defines its event
 * names; unknown names are ignored.
 */
type Events<E extends string> = Partial<Record<E, Action[]>>;

// --- elements ---

/**
 * How a splat appears when it becomes visible; disappearing plays it backwards, and a change
 * partway through turns back from where it has got to. Lengths are fractions of the splat's own
 * size, so a transition looks alike on any splat.
 */
type SplatTransition = {
    /**
     * `fade` fades the whole splat. `dissolve` shows each gaussian at its own moment. `reveal`
     * grows the splat out from a point behind a soft front. `scatter` flies its gaussians in from
     * around their places.
     */
    type: 'fade' | 'dissolve' | 'reveal' | 'scatter';
    /** Seconds. 0 switches at once. */
    duration: number;
    /** Reveal: the node the front grows out from. Default: the centre of the splat's bounds. */
    from?: number;
    /** Reveal: the front's width, as a fraction of the farthest it travels. Default 0.2. */
    softness?: number;
    /** Scatter: how far gaussians fly in from, as a fraction of the splat's radius. Default 0.5. */
    distance?: number;
    /**
     * Dissolve: the size of the patches that appear together, as a fraction of the splat's
     * radius. Default 0: each gaussian at its own moment.
     */
    grain?: number;
};

/**
 * A gaussian splat placed at `node`: `gsplat` indexes `assets.gsplat`. Splats switch, layer and
 * crossfade by `visible` and their transitions.
 */
type Splat = Named & {
    node: number;
    gsplat: number;
    /**
     * Whether it shows; default true. A value like any other: `set` and tracks write it as 0 or
     * 1 (0.5 or more is visible), and each change plays `transition`.
     */
    visible?: boolean;
    /** How it appears and disappears. Default: a fade over 0.5 seconds. */
    transition?: SplatTransition;
};

/** A camera mode the user can choose. Animation playback is not a user mode. */
type CameraMode = 'orbit' | 'fly' | 'walk';

/** A `[min, max]` range. */
type Range = [number, number];

/**
 * Limits on orbit mode, each about the view the camera arrives at (its home, or an annotation's
 * view), so one camera's limits mean the same for every view it's given. Absent fields are
 * unrestricted.
 */
type OrbitLimits = {
    /** Degrees below and above the view's elevation, kept within straight down and up. */
    pitch?: Range;
    /** Degrees either side of the view's heading. */
    yaw?: Range;
    /** Factors of the view's distance from its focus point, `[0.5, 2]` half to double. `min` is greater than 0. */
    distance?: Range;
    /** Whether the user can move the focus point. Default true. */
    pan?: boolean;
};

/**
 * What the user may do while this camera is live. A camera offering no modes is locked: the user
 * can't move it, and an animation may move its node.
 */
type CameraControls = {
    /** Camera modes offered; the user switches between them in place. Default: all. `[]` locks the camera. */
    modes?: CameraMode[];
    /**
     * The mode the camera starts in; one of `modes`. Required when `modes` offers any. Absent: the
     * viewer's choice for the scene (orbit from outside the splats' bounds, else walk where it's
     * allowed, else fly).
     */
    mode?: CameraMode;
    orbit?: OrbitLimits;
    /**
     * Keeps the point the user moves inside a volume's shapes, an index into `elements.volume`:
     * orbit's focus point, so panning stays within it, and the camera in fly and walk. Absent:
     * unbounded.
     */
    bounds?: number;
    /**
     * Locked cameras only: the interactive camera the user's input hands the view to, starting
     * from where the view is. Absent: input is ignored.
     */
    takeover?: number;
};

/**
 * How the view arrives at a camera when it becomes live: `blend` moves the view there over
 * `duration` seconds (absent: longer for a longer move, 1.2 to 2.4 seconds; 0: a cut); `fade` goes
 * to black over half of `duration` (then required), cuts, and comes back over the other half.
 */
type Transition = {
    type: 'blend' | 'fade';
    duration?: number;
};

/**
 * A camera at its node's transform, looking down the node's -Z with +Y up; each camera has a node
 * of its own. Animating the node moves the camera. A node that looks at another (`lookAt`) aims the
 * camera at it, that node being the focus point, whoever moves the camera: an animation, or the
 * user's modes within their limits, bounds and collision, the view then turned to it (and by its
 * roll) each frame.
 */
type Camera = Named & {
    node: number;
    /** Vertical field of view, degrees. Animatable. */
    fov: number;
    /**
     * Distance ahead to the focus point, orbit's centre, in the node's units. Greater than 0.
     * Required unless the node looks at another, which is then the focus point (and `focus` absent).
     */
    focus?: number;
    /** Absent: every mode, unlimited. */
    controls?: CameraControls;
    /** How the view through it looks: an index into `looks`. Default 0. */
    look?: number;
    /**
     * How black the view through it is, 0 clear to 1 black; default 0. Animatable: tracks and
     * `set` change it, and it comes back when they stop.
     */
    fade?: number;
    /** How the view arrives at it. Default: a cut. */
    transition?: Transition;
    /** Offered in the viewer's camera picker, by its name, else its node's (then required). Default false. */
    listed?: boolean;
};

/**
 * A sound: `audio` indexes `assets.audio`. A sound with a `distance` is 3D: it sits at its `node`
 * (then required), heard from where it is and up to `distance` away, in the node's units; the
 * viewer picks the falloff. Without a `distance` it plays flat, as a backtrack. `gain` is its
 * loudness, 0..1, and `pitch` its playback rate, 0.25..4 (default 1), both animatable. `autoplay`
 * starts at the first user gesture.
 */
type Sound = Named & {
    node?: number;
    audio: number;
    gain: number;
    pitch?: number;
    loop: boolean;
    autoplay: boolean;
    distance?: number;
};

/**
 * A mesh placed at `node`: `mesh` indexes `assets.mesh`, a `.glb` drawn with its own materials,
 * moving, turning and scaling with its node. Its animations don't play.
 */
type Mesh = Named & {
    node: number;
    mesh: number;
};

/**
 * Collision for walk mode and navigation, from a mesh or voxel asset, naming the table it indexes.
 * At most one per document for now, and its node's world transform may only rotate about the
 * vertical axis.
 */
type Collision = Named & { node: number } & ({ mesh: number } | { voxel: number; lighting?: CollisionLighting });

/**
 * How a voxel collision's lighting lights the scene's meshes. Most captures are low dynamic range,
 * their brightest colours clipped at 1, so for lighting a colour's brightest channel from `cutoff`
 * up is expanded, its hue kept, to `max` at 1: smoothly, the curve leaving the cutoff at the slope
 * below it and rising exponentially. A `max` of 1 or less expands nothing.
 */
type CollisionLighting = {
    /** Where the expansion starts, 0 to under 1. Default 0.8. */
    cutoff?: number;
    /** What a colour at 1 becomes. Default 64. */
    max?: number;
};

/**
 * One of a volume's shapes, centred on its own node, in that node's space, so it moves, rotates and
 * scales (uniformly) with it. The shapes are the engine's: a box, a sphere, or a capsule, cylinder
 * or cone along the node's +Y, `height` being the whole height (a capsule's caps included, so at
 * least twice its radius; a cone's apex at `+height / 2`).
 */
type VolumeShape = { node: number } & (
    | { shape: 'box'; halfExtents: Vec3 }
    | { shape: 'sphere'; radius: number }
    | { shape: 'capsule' | 'cylinder' | 'cone'; radius: number; height: number }
);

/**
 * A region: the union of its shapes, each on its own node, a child of the volume's node, so the
 * whole moves with the volume's node and each shape with its own. Effects act on the gaussians
 * inside it, and its `on` events run when the viewer camera enters or leaves it, or a click's pick
 * point lands in it.
 */
type Volume = Named & {
    node: number;
    /** One to `MAX_VOLUME_SHAPES`. */
    shapes: VolumeShape[];
    /**
     * How far inside its shapes its effects fade in from nothing at their surface, a distance in its
     * node's space; default 0 (full strength right up to the surface). Nothing acts beyond them.
     */
    falloff?: number;
    on?: Events<'enter' | 'exit' | 'click'>;
};

/**
 * How a hide effect hides across its volume's falloff: the transitions a splat appears by, played
 * through space instead of time, from shown at the volume's surface to gone at the falloff's depth inside.
 * With no falloff, each is a hard cut. Lengths are shares of the falloff. A cut instead cuts
 * through the gaussians exactly at the volume's surface, pixel by pixel, the falloff unused, with
 * a glowing rim along the cut.
 */
type HideTransition = {
    /** `fade`: gaussians fade. `dissolve`: each goes at its own place in the falloff. `reveal`: a soft edge. `scatter`: they blow away. `cut`: cut away at the surface. */
    type: 'fade' | 'dissolve' | 'reveal' | 'scatter' | 'cut';
    /** Reveal: the edge's width, a share of the falloff (0 to 1). Default 0.2. */
    softness?: number;
    /** Scatter: how far gaussians fly, a share of the falloff. Default 1. */
    distance?: number;
    /** Dissolve: the size of the patches that go together, a share of the falloff. Default 0: each gaussian alone. */
    grain?: number;
    /** Cut: the rim's colour. Default [1, 0.7, 0.3]. */
    color?: Vec3;
    /** Cut: the rim's brightness, a multiple of its colour; above 1 for bloom to catch it. Default 1. */
    glow?: number;
    /** Cut: the rim's width, in screen pixels; 0 for none. Default 2. */
    width?: number;
};

/**
 * A built-in effect on the gaussians whose centres are inside `volume`, at full weight inside it
 * fading to nothing over the volume's `falloff` toward its surface. Unknown types are ignored, so new
 * effects are additive; each type's own values are fields beside these.
 */
type Effect = Named & {
    volume: number;
    /**
     * `hide` hides the gaussians (by `transition`). `wind` sways them and flutters them as leaves.
     * `move` carries them as `node` moves.
     */
    type: 'hide' | 'wind' | 'move';
    /** Whether it acts; default true. A value like any other: `set` and tracks write it as 0 or 1 (0.5 or more is on). */
    enabled?: boolean;
    /** Seconds it takes to come on or go off when switched, easing its strength; default 0, at once. */
    fade?: number;
    /** Acts on the gaussians outside the volume instead; default false. */
    invert?: boolean;
    /** Splats (indices into `elements.splat`) it applies to. Absent: every splat it overlaps. */
    splats?: number[];
    /** A hide's transition across the falloff. Default: a fade. */
    transition?: HideTransition;
    /**
     * Move: the node whose movement from where it rests (its `transform`) carries the gaussians,
     * turning them about its origin, so a track or a `set` on it moves them; its scale is ignored.
     * Absent, they stay.
     */
    node?: number;
    /** Wind: how far the gaussians sway at the top of the volume, in its node's units. Default 0.02. */
    strength?: number;
    /** Wind: sways per second. Default 0.5. */
    speed?: number;
    /** Wind: the heading it blows toward, degrees around the world's up axis from +X. Default 0. */
    direction?: number;
    /** Wind: how much gusts vary it, 0 to 1. Default 0.5. */
    gust?: number;
    /** Wind: how far each leaf rocks, in degrees. Default 12. */
    flutter?: number;
    /** Wind: leaf rocks per second. Default 1.5. */
    flutterSpeed?: number;
    /** Wind: the size of a leaf (the gaussians that rock together), in the volume node's units. Default 0.05. */
    leafSize?: number;
};

/**
 * Where an annotation is seen from, in its node's local space: the camera's eye, the point it looks
 * at and orbits, and its field of view in degrees (absent: the camera's).
 */
type AnnotationView = {
    position: Vec3;
    target: Vec3;
    fov?: number;
};

/**
 * A point of interest at the origin of `node`, a node of its own, so the node's transform places it
 * and turns its view. Its camera, its own else the scene's `annotationCamera`, frames it: selecting
 * it makes that camera live, as `setCamera` does, and runs `on.select`. With neither, the live
 * camera frames it, flying to its view where the visitor moves that camera; otherwise (no view, or
 * a locked live camera) it shows in place.
 */
type Annotation = Named & {
    node: number;
    title: string;
    text: string;
    /** An index into `elements.camera`, in place of the scene's `annotationCamera`. */
    camera?: number;
    /**
     * Where its camera (not locked) arrives instead of its home, so annotations share one camera
     * and its settings, each seen from its own view. Its orbit limits apply about the view; Reset
     * still returns to the camera's home. Absent: the camera's home, or in place for the live camera.
     */
    view?: AnnotationView;
    on?: Events<'select' | 'deselect'>;
};

// --- animation ---

/**
 * Keyframed values on one target. Value names are relative to the target (`fov` and `fade` on a
 * camera; `visible` (0 or 1) and `time` on a splat; `gain` on a sound; `enabled` on an effect;
 * `position`, `rotation` (Euler degrees, as its `transform`'s, interpolated each angle on its own,
 * so a key 360 on turns once round) and `scale` (uniform) on a node, in its parent's space, in
 * place of its `transform`, and `roll` (degrees) on a node that looks at another, in place of its
 * `lookAt.roll`, a node looking at another having no `rotation`; `timeOfDay` on
 * `background.skybox`). A camera moves with its node, and turns with the node its node looks at.
 * The viewer ignores targets and values it doesn't know. All
 * times are in seconds, as in glTF. Keyframe times are non-decreasing and within `duration`; two
 * keys at the same time are a cut, an instant jump. A track is self-contained: its `duration`,
 * `loopMode` and `interpolation` define its whole curve, so it means the same in any animation.
 * It maps its animation's clock time onto its own time: `none` holds the last value after
 * `duration`, `repeat` wraps every `duration` (closing the curve into a loop), `pingpong` bounces.
 */
type Track = {
    target: TrackTarget;
    /** Seconds. */
    duration: number;
    loopMode: 'none' | 'repeat' | 'pingpong';
    interpolation: 'step' | 'linear' | 'spline';
    /** Spline only. Default 1. */
    smoothness?: number;
    keyframes: {
        times: number[];
        values: Record<string, number[]>;
    };
};

/** Actions fired when an animation's clock passes `time` (seconds). */
type Marker = {
    time: number;
    actions: Action[];
};

/**
 * A camera path the viewer makes, in place of keys, for the camera on the target node (a locked
 * one, its node looking at another): from where the two rest and, for `auto`, the splats'
 * bounds, so the viewer can change how it's made and every document asking for it follows.
 * `rotate` orbits the node looked at, `figure8` traces a small figure 8 about where the camera is,
 * and `auto` chooses as the viewer does for a scene with no animation (rotate from outside the
 * splats' bounds, else the figure 8). It writes the `position` of the camera's node alone, going
 * round once per `duration`, which `loopMode` maps the animation's clock onto as a keyed track's
 * does; the node looked at is free to rest or be keyed. A tour's camera is the child of the node it
 * looks at, so its path is about its parent and moves, turns and scales with it.
 */
type GeneratedTrack = {
    target: { node: number };
    generate: 'auto' | 'rotate' | 'figure8';
    /** Seconds: once round. */
    duration: number;
    loopMode: 'none' | 'repeat' | 'pingpong';
};

/**
 * Tracks played together on one clock. `duration` (seconds) and `loopMode` drive that clock; each
 * track maps clock time onto its own curve, keyed or generated. No two tracks write the same value
 * on the same target. `end` fires when a non-looping animation finishes; `interrupt` when the user
 * takes the camera from it.
 */
type Animation = Named & {
    /**
     * Whether the user controls it from the timeline: controllable animations are listed in the
     * timeline's dropdown by `name` (then required); others run in the background, controlled only
     * through events and the API.
     */
    controllable: boolean;
    duration: number;
    loopMode: 'none' | 'repeat' | 'pingpong';
    /** Frames a second its keys were authored on, for editors to show and snap to; playback ignores it. */
    frameRate?: number;
    tracks: (Track | GeneratedTrack)[];
    markers?: Marker[];
    on?: Events<'end' | 'interrupt'>;
};

// --- presentation ---

/** Post-processing applied to the rendered image. Each effect is independently toggled. */
type PostEffects = {
    sharpness: {
        enabled: boolean;
        amount: number;
    };
    bloom: {
        enabled: boolean;
        intensity: number;
        blurLevel: number;
    };
    grading: {
        enabled: boolean;
        brightness: number;
        contrast: number;
        saturation: number;
        tint: Vec3;
    };
    vignette: {
        enabled: boolean;
        intensity: number;
        inner: number;
        outer: number;
        curvature: number;
    };
    fringing: {
        enabled: boolean;
        intensity: number;
    };
};

/**
 * Fog. The viewer builds a simple exponential fog from these. It depends only on `distance`, so
 * adding or moving splats never changes it.
 */
type Fog = {
    /** Whether it shows. Default true; off keeps its settings for when it's back on. */
    enabled?: boolean;
    /** sRGB. */
    color: Vec3;
    /** World units at which the fog is nearly opaque (95%). Animatable. */
    distance: number;
};

/**
 * A look: tone mapping and post effects, a preset cameras share. The view takes the look of the
 * camera it is through.
 */
type Look = Named & {
    tonemapping: 'linear' | 'filmic' | 'hejl' | 'aces' | 'aces2' | 'neutral';
    postEffects: PostEffects;
};

/** How the whole scene is rendered, whatever camera it is seen through. */
type Rendering = {
    highPrecisionRendering: boolean;
    /** Absent means no fog. */
    fog?: Fog;
};

/** Controls shared by both skybox types. */
type SkyboxControls = {
    /** Degrees about the vertical axis, relative to the world. Default 0. */
    rotation?: number;
    /** Default 1. */
    brightness?: number;
    /** Default 1. */
    contrast?: number;
};

/** A skybox from an equirectangular image asset. */
type ImageSkybox = SkyboxControls & {
    type: 'image';
    /** An index into `assets.image`. */
    image: number;
};

/** The engine's dynamic sky: an atmosphere lit by the sun, with stars, the moon and clouds. */
type DynamicSkybox = SkyboxControls & {
    type: 'dynamic';
    /** Hours, 0 to 24, mapped onto the sun's position. Default 12. */
    timeOfDay?: number;
    /** Default 'none'. */
    clouds?: 'none' | 'flat' | 'volumetric';
    /** 0 (clear) to 1 (overcast). Default 0.45. */
    cloudCoverage?: number;
};

type Skybox = ImageSkybox | DynamicSkybox;

/**
 * What the viewer starts on. The runtime carries out each of `animations` as a `playAnimation`
 * action when the scene starts.
 */
type Start = {
    /**
     * An index into `elements.camera`: the first live camera. Animations move cameras but never
     * make one live: to open on a tour, start on its locked camera. Required when the scene has a
     * splat, so the opening view never depends on bounds.
     */
    camera?: number;
    /**
     * Indices into `animations`, started together on load; order doesn't matter. The timeline shows
     * the first controllable one that starts, else the first controllable one, so the animations'
     * order chooses it; the timeline is hidden only when none is controllable.
     */
    animations?: number[];
};

/**
 * What is in the scene, grouped by type, each entry naming the node that places it. Unknown types
 * are ignored, so new element types are additive.
 */
type Elements = {
    splat?: Splat[];
    camera?: Camera[];
    sound?: Sound[];
    mesh?: Mesh[];
    /** At most one for now. */
    collision?: Collision[];
    volume?: Volume[];
    effect?: Effect[];
    annotation?: Annotation[];
};

/** A published experience, v3: what is in the scene and how it is presented. */
type ExperienceSettingsV3 = {
    version: 3;
    baseUrl?: string;
    assets: Assets;
    rendering: Rendering;
    /** The looks cameras take, at least one; a camera with no `look` takes the first. */
    looks: Look[];
    background: {
        color: Vec3;
        skybox?: Skybox;
    };
    /** The scene hierarchy. Nodes no other node lists as a child are top-level. */
    nodes: SceneNode[];
    elements?: Elements;
    animations?: Animation[];
    start?: Start;
    /**
     * An index into `elements.camera`: the camera annotations frame themselves with, its look,
     * transition, modes and limits theirs, unless one names its own `camera`. Absent: the live camera.
     */
    annotationCamera?: number;
};

/**
 * The camera an annotation names to frame it: its own, else the scene's; undefined for the live
 * camera.
 */
const annotationCamera = (settings: ExperienceSettingsV3, annotation: Annotation) =>
    annotation.camera ?? settings.annotationCamera;

const TONEMAPPING = ['linear', 'filmic', 'hejl', 'aces', 'aces2', 'neutral'] as const;
const LOOP_MODES = ['none', 'repeat', 'pingpong'] as const;
const GENERATED_PATHS = ['auto', 'rotate', 'figure8'] as const;

/** Whether a track is keyed, not generated. */
const isKeyed = (track: Track | GeneratedTrack): track is Track => !('generate' in track);

// The values a track writes on its target: its keys', or a generated path's position
const trackValues = (track: Track | GeneratedTrack) =>
    isKeyed(track) ? Object.keys(track.keyframes.values) : ['position'];
const INTERPOLATIONS = ['step', 'linear', 'spline'] as const;
const CAMERA_MODES = ['orbit', 'fly', 'walk'] as const;
const TRANSITION_TYPES = ['blend', 'fade'] as const;
const SPLAT_TRANSITION_TYPES = ['fade', 'dissolve', 'reveal', 'scatter'] as const;
const HIDE_TRANSITION_TYPES = [...SPLAT_TRANSITION_TYPES, 'cut'] as const;
const SKYBOX_TYPES = ['image', 'dynamic'] as const;
const CLOUD_TYPES = ['none', 'flat', 'volumetric'] as const;
const ASSET_TYPES = ['gsplat', 'image', 'audio', 'mesh', 'voxel'] as const;
const TARGET_KINDS = ['camera', 'splat', 'sound', 'effect', 'node', 'setting'] as const;

// Values the viewer animates or sets per target kind, with the numbers per key
const TARGET_VALUES: Record<string, Map<string, number>> = {
    camera: new Map([
        ['fov', 1],
        ['fade', 1]
    ]),
    splat: new Map([
        ['time', 1],
        ['visible', 1]
    ]),
    sound: new Map([
        ['gain', 1],
        ['pitch', 1]
    ]),
    effect: new Map([['enabled', 1]]),
    // a node's transform in its parent's space: rotation as Euler degrees, as its transform's, or
    // the roll of one looking at another; scale uniform
    node: new Map([
        ['position', 3],
        ['rotation', 3],
        ['roll', 1],
        ['scale', 1]
    ])
};
// Values the viewer animates or sets on each scene-wide setting, one number per key
const SETTING_VALUES: Record<string, Map<string, number>> = {
    'background.skybox': new Map([
        ['timeOfDay', 1],
        ['cloudCoverage', 1],
        ['rotation', 1],
        ['brightness', 1],
        ['contrast', 1]
    ]),
    'rendering.fog': new Map([['distance', 1]])
};
// Known values that run from 0 to 1
const UNIT_VALUES = new Set(['fade', 'gain', 'enabled', 'visible', 'cloudCoverage']);
// A sound's pitch, a playback rate: the range browsers play
const PITCH_RANGE = [0.25, 4];

// What this viewer supports, for the strict check. Shape validation accepts unknown names so new
// features are additive; publishing checks against these so an older viewer can't silently drop one
const ELEMENT_TYPES = ['splat', 'camera', 'sound', 'mesh', 'collision', 'volume', 'effect', 'annotation'];
const EFFECT_TYPES = ['hide', 'wind', 'move'];
const VOLUME_SHAPES = ['box', 'sphere', 'capsule', 'cylinder', 'cone'];

/** The most shapes a volume may have. */
const MAX_VOLUME_SHAPES = 8;
const GSPLAT_FORMATS = ['sog', 'streamed-sog', 'ply', 'spz', 'lcc2', 'gsaf'];
const ACTIONS = [
    'playAnimation',
    'stopAnimation',
    'playSound',
    'stopSound',
    'set',
    'setCamera',
    'selectAnnotation',
    'openScene',
    'custom'
];
const SUPPORTED_TARGET_KINDS = ['camera', 'splat', 'sound', 'effect', 'node', 'setting'];
const VOLUME_EVENTS = ['enter', 'exit', 'click'];
const ANNOTATION_EVENTS = ['select', 'deselect'];
const ANIMATION_EVENTS = ['end', 'interrupt'];
// Node values that move what the node places: an animation writing them on a camera's node moves
// the camera, as `position` on the node it looks at does
const NODE_PLACE_VALUES = ['position', 'rotation', 'roll'];

type AssetType = (typeof ASSET_TYPES)[number];

// --- shape helpers ---

// An index into an array: a whole number, 0 or more. Range checks happen with the references.
const assertIndex = (value: unknown, path: string): number => {
    const n = assertNumber(value, path);
    if (!Number.isInteger(n) || n < 0) {
        throw new Error(`${path} must be an index (a whole number, 0 or more)`);
    }
    return n;
};

const assertPositive = (value: unknown, path: string): number => {
    const n = assertNumber(value, path);
    if (n <= 0) {
        throw new Error(`${path} must be greater than 0`);
    }
    return n;
};

const assertNonNegative = (value: unknown, path: string): number => {
    const n = assertNumber(value, path);
    if (n < 0) {
        throw new Error(`${path} must be 0 or more`);
    }
    return n;
};

const assertPitch = (value: unknown, path: string): number => {
    const n = assertNumber(value, path);
    if (n < PITCH_RANGE[0] || n > PITCH_RANGE[1]) {
        throw new Error(`${path} must be between ${PITCH_RANGE[0]} and ${PITCH_RANGE[1]}`);
    }
    return n;
};

const assertUnit = (value: unknown, path: string): number => {
    const n = assertNumber(value, path);
    if (n < 0 || n > 1) {
        throw new Error(`${path} must be between 0 and 1`);
    }
    return n;
};

// A scene id: a non-empty string the host resolves to a URL
const assertSceneId = (value: unknown, path: string): string => {
    const id = assertString(value, path);
    if (id.length === 0) {
        throw new Error(`${path} must not be empty`);
    }
    return id;
};

const validateName = (obj: Record<string, unknown>, path: string) => {
    if (obj.name !== undefined) assertString(obj.name, `${path}.name`);
};

const validateList = (data: unknown, path: string, validate: (item: unknown, path: string) => unknown) => {
    if (data === undefined) return;
    const list = assertArray(data, path);
    list.forEach((item: unknown, i: number) => validate(item, `${path}[${i}]`));
};

// --- shape validation ---

const validateTransform = (data: unknown, path: string): Transform => {
    const obj = assertObject(data, path);
    if (obj.position !== undefined) assertTuple3(obj.position, `${path}.position`);
    if (obj.rotation !== undefined) assertTuple3(obj.rotation, `${path}.rotation`);
    if (obj.scale !== undefined) assertPositive(obj.scale, `${path}.scale`);
    return data as Transform;
};

// A target names one known kind. A target with none of them is a kind the viewer doesn't know:
// accepted, and the track or action ignored, so new kinds are additive
const validateTrackTarget = (data: unknown, path: string): TrackTarget => {
    const obj = assertObject(data, path);
    const kinds = TARGET_KINDS.filter((k) => obj[k] !== undefined);
    if (kinds.length > 1) {
        throw new Error(`${path} must have only one of ${TARGET_KINDS.join(', ')}`);
    }
    if (kinds[0] === 'setting') assertString(obj.setting, `${path}.setting`);
    else if (kinds.length === 1) assertIndex(obj[kinds[0]], `${path}.${kinds[0]}`);
    return data as TrackTarget;
};

// The known values for a target's kind, if any
const knownValues = (target: TrackTarget) =>
    'setting' in target ? SETTING_VALUES[target.setting] : TARGET_VALUES[Object.keys(target)[0]];

// Values that run from 0 to 1, and a pitch, stay in range
const checkUnitValue = (name: string, numbers: number[], path: string) => {
    if (UNIT_VALUES.has(name) && numbers.some((n) => n < 0 || n > 1)) {
        throw new Error(`${path} must be between 0 and 1`);
    }
    if (name === 'pitch') numbers.forEach((n) => assertPitch(n, path));
};

const validateRange = (data: unknown, path: string): Range => {
    const arr = assertNumberArray(data, path);
    if (arr.length !== 2) {
        throw new Error(`${path} must have exactly 2 elements`);
    }
    if (arr[0] > arr[1]) {
        throw new Error(`${path} must be [min, max] with min <= max`);
    }
    return arr as Range;
};

const validateCameraControls = (data: unknown, path: string): CameraControls => {
    const obj = assertObject(data, path);
    let modes: unknown[] | undefined;
    if (obj.modes !== undefined) {
        modes = assertArray(obj.modes, `${path}.modes`);
        modes.forEach((m: unknown, i: number) => assertEnum(m, CAMERA_MODES, `${path}.modes[${i}]`));
        if (new Set(modes).size !== modes.length) {
            throw new Error(`${path}.modes must not repeat a mode`);
        }
        if (modes.length > 0 && obj.mode === undefined) {
            throw new Error(`${path}.mode is required when modes offers any`);
        }
    }
    const locked = modes?.length === 0;
    if (obj.mode !== undefined) {
        const mode = assertEnum(obj.mode, CAMERA_MODES, `${path}.mode`);
        if (modes && !modes.includes(mode)) {
            throw new Error(`${path}.mode '${mode}' must be one of modes (${modes.join(', ') || 'none'})`);
        }
    }
    if (obj.orbit !== undefined) {
        if (modes && !modes.includes('orbit')) {
            throw new Error(`${path}.orbit needs orbit among modes`);
        }
        const orbit = assertObject(obj.orbit, `${path}.orbit`);
        if (orbit.pitch !== undefined) validateRange(orbit.pitch, `${path}.orbit.pitch`);
        if (orbit.yaw !== undefined) validateRange(orbit.yaw, `${path}.orbit.yaw`);
        if (orbit.distance !== undefined) {
            const distance = validateRange(orbit.distance, `${path}.orbit.distance`);
            if (distance[0] <= 0) {
                throw new Error(`${path}.orbit.distance minimum must be greater than 0`);
            }
        }
        if (orbit.pan !== undefined) assertBoolean(orbit.pan, `${path}.orbit.pan`);
    }
    if (obj.bounds !== undefined) {
        assertIndex(obj.bounds, `${path}.bounds`);
        if (locked) throw new Error(`${path}.bounds is for a camera the user moves, and this one offers no modes`);
    }
    if (obj.takeover !== undefined) {
        assertIndex(obj.takeover, `${path}.takeover`);
        if (!locked) throw new Error(`${path}.takeover is for a locked camera (modes: [])`);
    }
    return data as CameraControls;
};

const validateTransition = (data: unknown, path: string): Transition => {
    const obj = assertObject(data, path);
    const type = assertEnum(obj.type, TRANSITION_TYPES, `${path}.type`);
    if (obj.duration !== undefined) assertNonNegative(obj.duration, `${path}.duration`);
    else if (type === 'fade') throw new Error(`${path}.duration is required for a fade`);
    return data as Transition;
};

const validateAsset = (data: unknown, path: string): Asset => {
    const obj = assertObject(data, path);
    validateName(obj, path);
    assertString(obj.url, `${path}.url`);
    return data as Asset;
};

// Unknown formats are accepted and not loaded, so new ones are additive
const validateGsplatAsset = (data: unknown, path: string): GsplatAsset => {
    validateAsset(data, path);
    assertString((data as Record<string, unknown>).format, `${path}.format`);
    return data as GsplatAsset;
};

const validateAssets = (data: unknown, path: string): Assets => {
    const obj = assertObject(data, path);
    ASSET_TYPES.forEach((type) =>
        validateList(obj[type], `${path}.${type}`, type === 'gsplat' ? validateGsplatAsset : validateAsset)
    );
    return data as Assets;
};

const validateNode = (data: unknown, path: string): SceneNode => {
    const obj = assertObject(data, path);
    validateName(obj, path);
    if (obj.transform !== undefined) validateTransform(obj.transform, `${path}.transform`);
    if (obj.lookAt !== undefined) {
        const lookAt = assertObject(obj.lookAt, `${path}.lookAt`);
        assertIndex(lookAt.node, `${path}.lookAt.node`);
        if (lookAt.roll !== undefined) assertNumber(lookAt.roll, `${path}.lookAt.roll`);
        if ((obj.transform as Transform | undefined)?.rotation !== undefined) {
            throw new Error(`${path}.transform.rotation must be absent: the node it looks at turns it`);
        }
    }
    validateList(obj.children, `${path}.children`, assertIndex);
    return data as SceneNode;
};

// Known actions are checked; unknown ones are ignored, so new actions are additive
const validateAction = (data: unknown, path: string): Action => {
    const obj = assertObject(data, path);
    const action = assertString(obj.action, `${path}.action`);
    switch (action) {
        case 'playAnimation':
        case 'stopAnimation':
            assertIndex(obj.animation, `${path}.animation`);
            break;
        case 'playSound':
        case 'stopSound':
            assertIndex(obj.sound, `${path}.sound`);
            break;
        case 'set': {
            const target = validateTrackTarget(obj.target, `${path}.target`);
            const known = knownValues(target);
            const values = assertObject(obj.values, `${path}.values`);
            if (Object.keys(values).length === 0) {
                throw new Error(`${path}.values must set at least one value`);
            }
            // a single-number value is a number, a multi-number value an array
            Object.entries(values).forEach(([name, value]) => {
                const vp = `${path}.values.${name}`;
                const perKey = known?.get(name);
                const numbers = typeof value === 'number' ? [value] : assertNumberArray(value, vp);
                if (
                    perKey !== undefined
                        ? perKey === 1
                            ? typeof value !== 'number'
                            : numbers.length !== perKey
                        : numbers.length === 0
                ) {
                    throw new Error(
                        `${vp} must be ${perKey === undefined || perKey === 1 ? 'a number' : `${perKey} numbers`}`
                    );
                }
                checkUnitValue(name, numbers, vp);
            });
            if (obj.duration !== undefined && assertNumber(obj.duration, `${path}.duration`) < 0) {
                throw new Error(`${path}.duration must not be negative`);
            }
            break;
        }
        case 'setCamera':
            assertIndex(obj.camera, `${path}.camera`);
            break;
        case 'selectAnnotation':
            assertIndex(obj.annotation, `${path}.annotation`);
            break;
        case 'openScene':
            assertSceneId(obj.scene, `${path}.scene`);
            break;
        case 'custom':
            assertString(obj.name, `${path}.name`);
            break;
    }
    return data as Action;
};

const validateActions = (data: unknown, path: string) => {
    assertArray(data, path);
    validateList(data, path, validateAction);
};

// A source's `on` map: known event names are checked, unknown ones ignored
const validateEvents = (data: unknown, path: string, names: readonly string[]) => {
    const obj = assertObject(data, path);
    names.forEach((name) => {
        if (obj[name] !== undefined) validateActions(obj[name], `${path}.${name}`);
    });
};

const validateSplat = (data: unknown, path: string): Splat => {
    const obj = assertObject(data, path);
    validateName(obj, path);
    assertIndex(obj.node, `${path}.node`);
    assertIndex(obj.gsplat, `${path}.gsplat`);
    if (obj.visible !== undefined) assertBoolean(obj.visible, `${path}.visible`);
    if (obj.transition !== undefined) validateSplatTransition(obj.transition, `${path}.transition`);
    return data as Splat;
};

const validateSplatTransition = (data: unknown, path: string): SplatTransition => {
    const obj = assertObject(data, path);
    assertEnum(obj.type, SPLAT_TRANSITION_TYPES, `${path}.type`);
    assertNonNegative(obj.duration, `${path}.duration`);
    if (obj.from !== undefined) assertIndex(obj.from, `${path}.from`);
    if (obj.softness !== undefined) assertPositive(obj.softness, `${path}.softness`);
    if (obj.distance !== undefined) assertPositive(obj.distance, `${path}.distance`);
    if (obj.grain !== undefined) assertNonNegative(obj.grain, `${path}.grain`);
    return data as SplatTransition;
};

const validateCamera = (data: unknown, path: string): Camera => {
    const obj = assertObject(data, path);
    validateName(obj, path);
    assertIndex(obj.node, `${path}.node`);
    assertNumber(obj.fov, `${path}.fov`);
    if (obj.focus !== undefined) assertPositive(obj.focus, `${path}.focus`);
    if (obj.controls !== undefined) validateCameraControls(obj.controls, `${path}.controls`);
    if (obj.look !== undefined) assertIndex(obj.look, `${path}.look`);
    if (obj.fade !== undefined) assertUnit(obj.fade, `${path}.fade`);
    if (obj.transition !== undefined) validateTransition(obj.transition, `${path}.transition`);
    if (obj.listed !== undefined) assertBoolean(obj.listed, `${path}.listed`);
    return data as Camera;
};

const validateSound = (data: unknown, path: string): Sound => {
    const obj = assertObject(data, path);
    validateName(obj, path);
    if (obj.node !== undefined) assertIndex(obj.node, `${path}.node`);
    assertIndex(obj.audio, `${path}.audio`);
    assertUnit(obj.gain, `${path}.gain`);
    if (obj.pitch !== undefined) assertPitch(obj.pitch, `${path}.pitch`);
    assertBoolean(obj.loop, `${path}.loop`);
    assertBoolean(obj.autoplay, `${path}.autoplay`);
    // a distance makes the sound 3D, placed at its node
    if (obj.distance !== undefined) {
        assertPositive(obj.distance, `${path}.distance`);
        assertIndex(obj.node, `${path}.node`);
    }
    return data as Sound;
};

const validateMesh = (data: unknown, path: string): Mesh => {
    const obj = assertObject(data, path);
    validateName(obj, path);
    assertIndex(obj.node, `${path}.node`);
    assertIndex(obj.mesh, `${path}.mesh`);
    return data as Mesh;
};

const validateCollision = (data: unknown, path: string): Collision => {
    const obj = assertObject(data, path);
    validateName(obj, path);
    assertIndex(obj.node, `${path}.node`);
    if ((obj.mesh === undefined) === (obj.voxel === undefined)) {
        throw new Error(`${path} must have exactly one of mesh or voxel`);
    }
    if (obj.mesh !== undefined) assertIndex(obj.mesh, `${path}.mesh`);
    if (obj.voxel !== undefined) assertIndex(obj.voxel, `${path}.voxel`);
    if (obj.lighting !== undefined) {
        if (obj.voxel === undefined) throw new Error(`${path}.lighting is only for voxel collision`);
        const lighting = assertObject(obj.lighting, `${path}.lighting`);
        if (lighting.cutoff !== undefined) {
            const cutoff = assertNonNegative(lighting.cutoff, `${path}.lighting.cutoff`);
            if (cutoff >= 1) throw new Error(`${path}.lighting.cutoff must be under 1`);
        }
        if (lighting.max !== undefined) assertPositive(lighting.max, `${path}.lighting.max`);
    }
    return data as Collision;
};

// Unknown shapes are accepted and ignored by the viewer, so new shapes are additive
const validateVolumeShape = (data: unknown, path: string): VolumeShape => {
    const obj = assertObject(data, path);
    assertIndex(obj.node, `${path}.node`);
    const shape = assertString(obj.shape, `${path}.shape`);
    if (shape === 'box') {
        const halfExtents = assertTuple3(obj.halfExtents, `${path}.halfExtents`);
        if (halfExtents.some((v) => v <= 0)) {
            throw new Error(`${path}.halfExtents must be greater than 0 on every axis`);
        }
    } else if (shape === 'sphere') {
        assertPositive(obj.radius, `${path}.radius`);
    } else if (shape === 'capsule' || shape === 'cylinder' || shape === 'cone') {
        assertPositive(obj.radius, `${path}.radius`);
        assertPositive(obj.height, `${path}.height`);
    }
    return data as VolumeShape;
};

const validateVolume = (data: unknown, path: string): Volume => {
    const obj = assertObject(data, path);
    validateName(obj, path);
    assertIndex(obj.node, `${path}.node`);
    if (!Array.isArray(obj.shapes) || obj.shapes.length < 1 || obj.shapes.length > MAX_VOLUME_SHAPES) {
        throw new Error(`${path}.shapes must be a list of 1 to ${MAX_VOLUME_SHAPES} shapes`);
    }
    validateList(obj.shapes, `${path}.shapes`, validateVolumeShape);
    if (obj.falloff !== undefined) assertNonNegative(obj.falloff, `${path}.falloff`);
    if (obj.on !== undefined) validateEvents(obj.on, `${path}.on`, VOLUME_EVENTS);
    return data as Volume;
};

// Unknown effect types are ignored, so only the shared settings are checked
const validateEffect = (data: unknown, path: string): Effect => {
    const obj = assertObject(data, path);
    validateName(obj, path);
    assertIndex(obj.volume, `${path}.volume`);
    assertString(obj.type, `${path}.type`);
    if (obj.enabled !== undefined) assertBoolean(obj.enabled, `${path}.enabled`);
    if (obj.fade !== undefined) assertNonNegative(obj.fade, `${path}.fade`);
    if (obj.invert !== undefined) assertBoolean(obj.invert, `${path}.invert`);
    validateList(obj.splats, `${path}.splats`, assertIndex);
    if (obj.transition !== undefined) validateHideTransition(obj.transition, `${path}.transition`);
    for (const key of ['strength', 'speed', 'flutter', 'flutterSpeed'] as const) {
        if (obj[key] !== undefined) assertNonNegative(obj[key], `${path}.${key}`);
    }
    if (obj.node !== undefined) assertIndex(obj.node, `${path}.node`);
    if (obj.direction !== undefined) assertNumber(obj.direction, `${path}.direction`);
    if (obj.gust !== undefined) assertUnit(obj.gust, `${path}.gust`);
    if (obj.leafSize !== undefined) assertPositive(obj.leafSize, `${path}.leafSize`);
    return data as Effect;
};

const validateHideTransition = (data: unknown, path: string): HideTransition => {
    const obj = assertObject(data, path);
    assertEnum(obj.type, HIDE_TRANSITION_TYPES, `${path}.type`);
    if (obj.softness !== undefined && assertUnit(obj.softness, `${path}.softness`) === 0) {
        throw new Error(`${path}.softness must be greater than 0`);
    }
    if (obj.distance !== undefined) assertPositive(obj.distance, `${path}.distance`);
    if (obj.grain !== undefined) assertNonNegative(obj.grain, `${path}.grain`);
    if (obj.color !== undefined) {
        assertTuple3(obj.color, `${path}.color`).forEach((c, i) => assertNonNegative(c, `${path}.color[${i}]`));
    }
    if (obj.glow !== undefined) assertNonNegative(obj.glow, `${path}.glow`);
    if (obj.width !== undefined) assertNonNegative(obj.width, `${path}.width`);
    return data as HideTransition;
};

const validateAnnotation = (data: unknown, path: string): Annotation => {
    const obj = assertObject(data, path);
    validateName(obj, path);
    assertIndex(obj.node, `${path}.node`);
    assertString(obj.title, `${path}.title`);
    assertString(obj.text, `${path}.text`);
    if (obj.camera !== undefined) assertIndex(obj.camera, `${path}.camera`);
    if (obj.view !== undefined) {
        const view = assertObject(obj.view, `${path}.view`);
        assertTuple3(view.position, `${path}.view.position`);
        assertTuple3(view.target, `${path}.view.target`);
        if (view.fov !== undefined) assertNumber(view.fov, `${path}.view.fov`);
    }
    if (obj.on !== undefined) validateEvents(obj.on, `${path}.on`, ANNOTATION_EVENTS);
    return data as Annotation;
};

const validateTrack = (data: unknown, path: string): Track | GeneratedTrack => {
    const obj = assertObject(data, path);
    if (obj.generate !== undefined) {
        const target = validateTrackTarget(obj.target, `${path}.target`);
        if (!('node' in target)) throw new Error(`${path}.target must be a node: a generated path moves a camera's node`);
        assertEnum(obj.generate, GENERATED_PATHS, `${path}.generate`);
        assertPositive(obj.duration, `${path}.duration`);
        assertEnum(obj.loopMode, LOOP_MODES, `${path}.loopMode`);
        if (obj.keyframes !== undefined) throw new Error(`${path} is generated, so has no keyframes`);
        return data as GeneratedTrack;
    }
    const target = validateTrackTarget(obj.target, `${path}.target`);
    const duration = assertPositive(obj.duration, `${path}.duration`);
    assertEnum(obj.loopMode, LOOP_MODES, `${path}.loopMode`);
    assertEnum(obj.interpolation, INTERPOLATIONS, `${path}.interpolation`);
    if (obj.smoothness !== undefined) assertNumber(obj.smoothness, `${path}.smoothness`);

    const kf = assertObject(obj.keyframes, `${path}.keyframes`);
    const times = assertNumberArray(kf.times, `${path}.keyframes.times`);
    if (times.length === 0) {
        throw new Error(`${path}.keyframes.times must have at least one key`);
    }

    // Each value has a fixed count of numbers per key: known for the target's values, any whole
    // multiple of the key count for values the viewer doesn't know
    const known = knownValues(target);
    const vals = assertObject(kf.values, `${path}.keyframes.values`);
    Object.entries(vals).forEach(([name, value]) => {
        const vp = `${path}.keyframes.values.${name}`;
        const numbers = assertNumberArray(value, vp);
        const perKey = known?.get(name);
        if (
            perKey !== undefined
                ? numbers.length !== times.length * perKey
                : numbers.length === 0 || numbers.length % times.length !== 0
        ) {
            throw new Error(`${vp} must have ${perKey ?? 'a whole number of'} value(s) per key`);
        }
        checkUnitValue(name, numbers, vp);
    });

    // Times are within the track and non-decreasing; a repeated time is a cut, with at least one
    // key either side
    if (times[0] < 0 || times[times.length - 1] > duration) {
        throw new Error(`${path}.keyframes.times must be between 0 and the track's duration`);
    }
    const cuts = new Set<number>();
    for (let i = 1; i < times.length; i++) {
        if (times[i] < times[i - 1]) {
            throw new Error(`${path}.keyframes.times must be non-decreasing`);
        }
        if (times[i] === times[i - 1]) {
            if (cuts.has(times[i])) {
                throw new Error(`${path}.keyframes.times has more than two keys at ${times[i]}`);
            }
            if (i === 1 || i === times.length - 1) {
                throw new Error(`${path}.keyframes.times has a cut at ${times[i]} with no key before or after it`);
            }
            cuts.add(times[i]);
        }
    }

    return data as Track;
};

const validateAnimation = (data: unknown, path: string): Animation => {
    const obj = assertObject(data, path);
    validateName(obj, path);
    if (assertBoolean(obj.controllable, `${path}.controllable`) && obj.name === undefined) {
        throw new Error(`${path}.name is required for a controllable animation, as its timeline label`);
    }
    const duration = assertPositive(obj.duration, `${path}.duration`);
    assertEnum(obj.loopMode, LOOP_MODES, `${path}.loopMode`);
    if (obj.frameRate !== undefined) assertPositive(obj.frameRate, `${path}.frameRate`);
    assertArray(obj.tracks, `${path}.tracks`);
    validateList(obj.tracks, `${path}.tracks`, validateTrack);

    // tracks start together, so two writing the same value can't be ordered: reject them
    const written = new Map<string, number>();
    (obj.tracks as (Track | GeneratedTrack)[]).forEach((track, j) => {
        trackValues(track).forEach((name) => {
            const key = `${JSON.stringify(track.target)} ${name}`;
            if (written.has(key)) {
                throw new Error(
                    `${path}.tracks[${j}] writes ${name} on the same target as tracks[${written.get(key)}]`
                );
            }
            written.set(key, j);
        });
    });

    validateList(obj.markers, `${path}.markers`, (m, mp) => {
        const marker = assertObject(m, mp);
        const time = assertNumber(marker.time, `${mp}.time`);
        if (time < 0 || time > duration) {
            throw new Error(`${mp}.time must be between 0 and the animation's duration`);
        }
        validateActions(marker.actions, `${mp}.actions`);
    });
    if (obj.on !== undefined) validateEvents(obj.on, `${path}.on`, ANIMATION_EVENTS);
    return data as Animation;
};

// Unknown element types are ignored, so new ones are additive
const validateElements = (data: unknown, path: string): Elements => {
    const obj = assertObject(data, path);
    validateList(obj.splat, `${path}.splat`, validateSplat);
    validateList(obj.camera, `${path}.camera`, validateCamera);
    validateList(obj.sound, `${path}.sound`, validateSound);
    validateList(obj.mesh, `${path}.mesh`, validateMesh);
    validateList(obj.collision, `${path}.collision`, validateCollision);
    validateList(obj.volume, `${path}.volume`, validateVolume);
    validateList(obj.effect, `${path}.effect`, validateEffect);
    validateList(obj.annotation, `${path}.annotation`, validateAnnotation);
    return data as Elements;
};

const validatePostEffects = (data: unknown, path: string): PostEffects => {
    const obj = assertObject(data, path);

    const sh = assertObject(obj.sharpness, `${path}.sharpness`);
    assertBoolean(sh.enabled, `${path}.sharpness.enabled`);
    assertNumber(sh.amount, `${path}.sharpness.amount`);

    const bl = assertObject(obj.bloom, `${path}.bloom`);
    assertBoolean(bl.enabled, `${path}.bloom.enabled`);
    assertNumber(bl.intensity, `${path}.bloom.intensity`);
    assertNumber(bl.blurLevel, `${path}.bloom.blurLevel`);

    const gr = assertObject(obj.grading, `${path}.grading`);
    assertBoolean(gr.enabled, `${path}.grading.enabled`);
    assertNumber(gr.brightness, `${path}.grading.brightness`);
    assertNumber(gr.contrast, `${path}.grading.contrast`);
    assertNumber(gr.saturation, `${path}.grading.saturation`);
    assertTuple3(gr.tint, `${path}.grading.tint`);

    const vi = assertObject(obj.vignette, `${path}.vignette`);
    assertBoolean(vi.enabled, `${path}.vignette.enabled`);
    assertNumber(vi.intensity, `${path}.vignette.intensity`);
    assertNumber(vi.inner, `${path}.vignette.inner`);
    assertNumber(vi.outer, `${path}.vignette.outer`);
    assertNumber(vi.curvature, `${path}.vignette.curvature`);

    const fr = assertObject(obj.fringing, `${path}.fringing`);
    assertBoolean(fr.enabled, `${path}.fringing.enabled`);
    assertNumber(fr.intensity, `${path}.fringing.intensity`);

    return data as PostEffects;
};

const validateFog = (data: unknown, path: string): Fog => {
    const obj = assertObject(data, path);
    if (obj.enabled !== undefined) assertBoolean(obj.enabled, `${path}.enabled`);
    assertTuple3(obj.color, `${path}.color`);
    assertPositive(obj.distance, `${path}.distance`);
    return data as Fog;
};

const validateRendering = (data: unknown, path: string): Rendering => {
    const obj = assertObject(data, path);
    assertBoolean(obj.highPrecisionRendering, `${path}.highPrecisionRendering`);
    if (obj.fog !== undefined) validateFog(obj.fog, `${path}.fog`);
    return data as Rendering;
};

const validateLook = (data: unknown, path: string): Look => {
    const obj = assertObject(data, path);
    validateName(obj, path);
    assertEnum(obj.tonemapping, TONEMAPPING, `${path}.tonemapping`);
    validatePostEffects(obj.postEffects, `${path}.postEffects`);
    return data as Look;
};

const validateSkybox = (data: unknown, path: string): Skybox => {
    const obj = assertObject(data, path);
    const type = assertEnum(obj.type, SKYBOX_TYPES, `${path}.type`);
    if (obj.rotation !== undefined) assertNumber(obj.rotation, `${path}.rotation`);
    if (obj.brightness !== undefined) assertNumber(obj.brightness, `${path}.brightness`);
    if (obj.contrast !== undefined) assertNumber(obj.contrast, `${path}.contrast`);
    if (type === 'image') {
        assertIndex(obj.image, `${path}.image`);
    } else {
        if (obj.timeOfDay !== undefined) {
            const hours = assertNumber(obj.timeOfDay, `${path}.timeOfDay`);
            if (hours < 0 || hours > 24) {
                throw new Error(`${path}.timeOfDay must be between 0 and 24`);
            }
        }
        if (obj.clouds !== undefined) assertEnum(obj.clouds, CLOUD_TYPES, `${path}.clouds`);
        if (obj.cloudCoverage !== undefined) assertUnit(obj.cloudCoverage, `${path}.cloudCoverage`);
    }
    return data as Skybox;
};

const validateStart = (data: unknown, path: string): Start => {
    const obj = assertObject(data, path);
    if (obj.camera !== undefined) assertIndex(obj.camera, `${path}.camera`);
    validateList(obj.animations, `${path}.animations`, assertIndex);
    if (obj.timeline !== undefined) assertIndex(obj.timeline, `${path}.timeline`);
    return data as Start;
};

// --- cross-reference validation ---

// Whether a camera offers the user no modes, so only animations move it
const isLocked = (camera: Camera) => camera.controls?.modes?.length === 0;

/**
 * What an element is called: its own name, else its node's; undefined when neither has one. Hosts
 * address elements by it, and the camera picker shows it.
 *
 * @param settings - The document.
 * @param element - The element.
 * @returns Its name.
 */
const elementName = (settings: ExperienceSettingsV3, element: { name?: string; node?: number }) =>
    element.name ?? (element.node === undefined ? undefined : settings.nodes[element.node]?.name);

/**
 * The nodes looking at others, in the order to turn them: each after those turning a node above it
 * or above the node it looks at, which move where it is and what it looks at. The nodes are trees.
 *
 * @param nodes - The document's nodes.
 * @returns Their indices, in order.
 * @throws When a node looks at itself or a node below it (turning it would move what it looks at),
 * or turning them loops.
 */
const aimOrder = (nodes: readonly SceneNode[]): number[] => {
    const parent = new Array<number>(nodes.length).fill(-1);
    nodes.forEach((n, i) => (n.children ?? []).forEach((c) => (parent[c] = i)));
    const above = (i: number) => {
        const out: number[] = [];
        for (let p = parent[i]; p >= 0 && out.length < nodes.length; p = parent[p]) out.push(p);
        return out;
    };
    nodes.forEach((n, i) => {
        if (!n.lookAt) return;
        const lp = `settings.nodes[${i}].lookAt.node`;
        if (n.lookAt.node === i) throw new Error(`${lp} must be another node, not node ${i} itself`);
        if (above(n.lookAt.node).includes(i)) {
            throw new Error(`${lp} must not be below node ${i}, which turning would move it, got ${n.lookAt.node}`);
        }
    });
    const order: number[] = [];
    const state = new Map<number, 'visiting' | 'done'>();
    const visit = (i: number) => {
        if (state.get(i) === 'done') return;
        if (state.get(i) === 'visiting') {
            throw new Error(`settings.nodes[${i}].lookAt loops: turning it depends on turning it`);
        }
        state.set(i, 'visiting');
        for (const n of [...above(i), ...above(nodes[i].lookAt!.node)]) if (nodes[n]?.lookAt) visit(n);
        state.set(i, 'done');
        order.push(i);
    };
    nodes.forEach((n, i) => n.lookAt && visit(i));
    return order;
};

/**
 * Checks the rules that span the document: every index in range of the array it names, the nodes
 * forming trees (each node with at most one parent, no cycles), at most one collision and only under rotations about the vertical
 * axis, action targets, and the animation rules. Runs after shape validation, so the input is
 * well formed.
 */
const validateReferences = (settings: ExperienceSettingsV3) => {
    const { nodes, animations = [] } = settings;
    const {
        splat: splats = [],
        camera: cameras = [],
        sound: sounds = [],
        mesh: meshes = [],
        collision: collisions = [],
        volume: volumes = [],
        effect: effects = [],
        annotation: annotations = []
    } = settings.elements ?? {};

    const checkIndex = (index: number, count: number, array: string, path: string) => {
        if (index >= count) {
            throw new Error(`${path} must index ${array} (${count} entries), got ${index}`);
        }
    };
    const checkAsset = (index: number, type: AssetType, path: string) => {
        checkIndex(index, settings.assets[type]?.length ?? 0, `assets.${type}`, path);
    };
    const checkNode = (index: number, path: string) => checkIndex(index, nodes.length, 'nodes', path);

    // the nodes form trees: every node has at most one parent, and nodes with none are top-level.
    // Every node must be reachable from a top-level node, which rules out cycles
    const parent = new Array<number>(nodes.length).fill(-1);
    nodes.forEach((node, i) => {
        (node.children ?? []).forEach((child, j) => {
            const cp = `settings.nodes[${i}].children[${j}]`;
            checkNode(child, cp);
            if (parent[child] !== -1) {
                throw new Error(`${cp}: node ${child} already has parent ${parent[child]}`);
            }
            parent[child] = i;
        });
    });

    // `upright[i]`: every transform from the top-level node down to node i only rotates about the
    // vertical axis, which is all the viewer's capsule query supports for collision
    const upright = new Array<boolean>(nodes.length).fill(false);
    const reached = new Array<boolean>(nodes.length).fill(false);
    const visit = (index: number, parentUpright: boolean) => {
        reached[index] = true;
        const r = nodes[index].transform?.rotation;
        upright[index] = parentUpright && !nodes[index].lookAt && (!r || (r[0] === 0 && r[2] === 0));
        (nodes[index].children ?? []).forEach((child) => visit(child, upright[index]));
    };
    nodes.forEach((_, i) => {
        if (parent[i] === -1) visit(i, true);
    });
    const looped = reached.indexOf(false);
    if (looped !== -1) {
        throw new Error(
            `settings.nodes[${looped}] is in a cycle: following its parents never reaches a top-level node`
        );
    }

    // a node looks at any node but itself and those below it, and turning them doesn't loop
    nodes.forEach((node, i) => {
        if (node.lookAt) checkNode(node.lookAt.node, `settings.nodes[${i}].lookAt.node`);
    });
    aimOrder(nodes);

    // elements: their node and assets
    splats.forEach((s, i) => {
        checkNode(s.node, `settings.elements.splat[${i}].node`);
        checkAsset(s.gsplat, 'gsplat', `settings.elements.splat[${i}].gsplat`);
        if (s.transition?.from !== undefined) checkNode(s.transition.from, `settings.elements.splat[${i}].transition.from`);
    });
    // each camera at a node of its own, as the node's transform is the camera's
    const nodeCamera = new Map<number, number>();
    // the locked cameras whose node looks at a node, by that node: moving it turns their view
    const lookedAtBy = new Map<number, number[]>();
    cameras.forEach((c, i) => {
        const cp = `settings.elements.camera[${i}].node`;
        checkNode(c.node, cp);
        if (nodeCamera.has(c.node)) {
            throw new Error(`${cp}: node ${c.node} already places camera ${nodeCamera.get(c.node)}`);
        }
        nodeCamera.set(c.node, i);
        const looksAt = nodes[c.node].lookAt?.node;
        if (looksAt !== undefined) {
            if (c.focus !== undefined) {
                throw new Error(
                    `settings.elements.camera[${i}].focus must be absent: its node looks at node ${looksAt}, the focus point`
                );
            }
            // moving it turns a locked camera's view; a camera the user moves only rests facing it
            if (isLocked(c)) lookedAtBy.set(looksAt, [...(lookedAtBy.get(looksAt) ?? []), i]);
        } else if (c.focus === undefined) {
            throw new Error(`settings.elements.camera[${i}].focus is required unless its node looks at another`);
        }
        if (c.look !== undefined) {
            checkIndex(c.look, settings.looks.length, 'looks', `settings.elements.camera[${i}].look`);
        }
        if (c.listed && elementName(settings, c) === undefined) {
            throw new Error(`settings.elements.camera[${i}] is listed, so it or its node needs a name`);
        }
        const controls = c.controls;
        const cp2 = `settings.elements.camera[${i}].controls`;
        if (controls?.bounds !== undefined) {
            checkIndex(controls.bounds, volumes.length, 'elements.volume', `${cp2}.bounds`);
        }
        if (controls?.takeover !== undefined) {
            checkIndex(controls.takeover, cameras.length, 'elements.camera', `${cp2}.takeover`);
            if (isLocked(cameras[controls.takeover])) {
                throw new Error(
                    `${cp2}.takeover must be a camera the user can move, got locked camera ${controls.takeover}`
                );
            }
        }
    });
    sounds.forEach((s, i) => {
        if (s.node !== undefined) checkNode(s.node, `settings.elements.sound[${i}].node`);
        checkAsset(s.audio, 'audio', `settings.elements.sound[${i}].audio`);
    });
    meshes.forEach((m, i) => {
        checkNode(m.node, `settings.elements.mesh[${i}].node`);
        checkAsset(m.mesh, 'mesh', `settings.elements.mesh[${i}].mesh`);
    });
    if (collisions.length > 1) {
        throw new Error('settings.elements.collision: only one collision is supported');
    }
    collisions.forEach((c, i) => {
        const cp = `settings.elements.collision[${i}]`;
        checkNode(c.node, `${cp}.node`);
        if ('mesh' in c) checkAsset(c.mesh, 'mesh', `${cp}.mesh`);
        else checkAsset(c.voxel, 'voxel', `${cp}.voxel`);
        if (!upright[c.node]) {
            throw new Error(`${cp}: collision may only be rotated about the vertical axis`);
        }
    });
    // a volume's shapes each on a node of its own, a child of the volume's node
    volumes.forEach((v, i) => {
        const vp = `settings.elements.volume[${i}]`;
        checkNode(v.node, `${vp}.node`);
        const children = nodes[v.node].children ?? [];
        v.shapes.forEach((shape, j) => {
            const sp = `${vp}.shapes[${j}].node`;
            checkNode(shape.node, sp);
            if (!children.includes(shape.node)) {
                throw new Error(`${sp} must be a child of the volume's node ${v.node}, got ${shape.node}`);
            }
            if (v.shapes.findIndex((other) => other.node === shape.node) !== j) {
                throw new Error(`${sp}: node ${shape.node} already places another of its shapes`);
            }
        });
    });
    effects.forEach((e, i) => {
        checkIndex(e.volume, volumes.length, 'elements.volume', `settings.elements.effect[${i}].volume`);
        if (e.node !== undefined) checkNode(e.node, `settings.elements.effect[${i}].node`);
        (e.splats ?? []).forEach((s, j) =>
            checkIndex(s, splats.length, 'elements.splat', `settings.elements.effect[${i}].splats[${j}]`)
        );
    });
    if (settings.annotationCamera !== undefined) {
        checkIndex(settings.annotationCamera, cameras.length, 'elements.camera', 'settings.annotationCamera');
    }
    annotations.forEach((a, i) => {
        checkNode(a.node, `settings.elements.annotation[${i}].node`);
        if (a.camera !== undefined) {
            checkIndex(a.camera, cameras.length, 'elements.camera', `settings.elements.annotation[${i}].camera`);
        }
        const camera = annotationCamera(settings, a);
        if (a.view && camera !== undefined && isLocked(cameras[camera])) {
            throw new Error(`settings.elements.annotation[${i}].view needs a camera that isn't locked`);
        }
    });

    const skybox = settings.background.skybox;
    if (skybox?.type === 'image') {
        checkAsset(skybox.image, 'image', 'settings.background.skybox.image');
    }

    // track and set targets
    const checkTarget = (t: TrackTarget, path: string) => {
        if ('camera' in t) checkIndex(t.camera, cameras.length, 'elements.camera', `${path}.camera`);
        else if ('splat' in t) checkIndex(t.splat, splats.length, 'elements.splat', `${path}.splat`);
        else if ('sound' in t) checkIndex(t.sound, sounds.length, 'elements.sound', `${path}.sound`);
        else if ('effect' in t) checkIndex(t.effect, effects.length, 'elements.effect', `${path}.effect`);
        else if ('node' in t) checkNode(t.node, `${path}.node`);
    };
    // a node looking at another has a roll and no rotation; any other node, the reverse
    const checkNodeValues = (t: TrackTarget, names: string[], path: string) => {
        if (!('node' in t)) return;
        const aimed = nodes[t.node].lookAt !== undefined;
        if (aimed && names.includes('rotation')) {
            throw new Error(`${path} writes rotation on node ${t.node}, which the node it looks at turns: write roll`);
        }
        if (!aimed && names.includes('roll')) {
            throw new Error(`${path} writes roll on node ${t.node}, which looks at no node`);
        }
    };

    // action targets
    const checkActions = (list: Action[] | undefined, path: string) => {
        (list ?? []).forEach((a, i) => {
            const ap = `${path}[${i}]`;
            switch (a.action) {
                case 'playAnimation':
                case 'stopAnimation':
                    checkIndex(a.animation, animations.length, 'animations', `${ap}.animation`);
                    break;
                case 'playSound':
                case 'stopSound':
                    checkIndex(a.sound, sounds.length, 'elements.sound', `${ap}.sound`);
                    break;
                case 'set':
                    checkTarget(a.target, `${ap}.target`);
                    checkNodeValues(a.target, Object.keys(a.values), ap);
                    break;
                case 'setCamera':
                    checkIndex(a.camera, cameras.length, 'elements.camera', `${ap}.camera`);
                    break;
                case 'selectAnnotation':
                    checkIndex(a.annotation, annotations.length, 'elements.annotation', `${ap}.annotation`);
                    break;
            }
        });
    };
    const checkEvents = (on: Events<string> | undefined, path: string) => {
        Object.entries(on ?? {}).forEach(([name, list]) => checkActions(list, `${path}.${name}`));
    };
    volumes.forEach((v, i) => checkEvents(v.on, `settings.elements.volume[${i}].on`));
    annotations.forEach((a, i) => checkEvents(a.on, `settings.elements.annotation[${i}].on`));

    // animations: targets resolve, and the cameras they move are locked
    animations.forEach((animation, i) => {
        const ap = `settings.animations[${i}]`;
        // the nodes whose position a track writes, which no other track may
        const positioned = new Map<number, number>();
        const position = (node: number, j: number) => {
            if (positioned.has(node)) {
                throw new Error(
                    `${ap}.tracks[${j}] writes position on node ${node}, as tracks[${positioned.get(node)}] does`
                );
            }
            positioned.set(node, j);
        };
        animation.tracks.forEach((track, j) => {
            const t = track.target;
            const tp = `${ap}.tracks[${j}]`;
            checkTarget(t, `${tp}.target`);
            const names = trackValues(track);
            checkNodeValues(t, names, tp);
            if (!('node' in t)) return;
            const own = nodeCamera.get(t.node);
            const moves = own !== undefined && names.some((name) => NODE_PLACE_VALUES.includes(name)) ? [own] : [];
            if (names.includes('position')) {
                position(t.node, j);
                moves.push(...(lookedAtBy.get(t.node) ?? []));
            }
            if (!isKeyed(track)) {
                const looksAt = nodes[t.node].lookAt?.node;
                if (own === undefined) throw new Error(`${tp} generates a camera path on a node that places no camera`);
                if (looksAt === undefined) {
                    throw new Error(`${tp} generates a camera path for camera ${own}, whose node looks at no node`);
                }
            }
            moves.forEach((camera) => {
                if (!isLocked(cameras[camera])) {
                    throw new Error(`${tp} moves camera ${camera}, which the user moves: lock it (controls.modes: [])`);
                }
            });
        });
        (animation.markers ?? []).forEach((m, j) => checkActions(m.actions, `${ap}.markers[${j}].actions`));
        checkEvents(animation.on, `${ap}.on`);
    });

    const start = settings.start;
    if (start?.camera !== undefined)
        checkIndex(start.camera, cameras.length, 'elements.camera', 'settings.start.camera');
    (start?.animations ?? []).forEach((a, i) =>
        checkIndex(a, animations.length, 'animations', `settings.start.animations[${i}]`)
    );
    if (start?.animations && new Set(start.animations).size !== start.animations.length) {
        throw new Error('settings.start.animations must not repeat an animation');
    }
    if (splats.length > 0 && start?.camera === undefined) {
        throw new Error('settings.start.camera is required when the scene has a splat');
    }
};

// --- strict check ---

/**
 * Throws on the first name this viewer doesn't support: splat formats, element types, effect
 * types, volume shapes, track and `set` targets and their values, events and actions. Shape validation ignores
 * these so new features are additive; producers run this before publishing for a given viewer.
 */
const checkSupported = (settings: ExperienceSettingsV3) => {
    const unsupported = (what: string, name: string, path: string) => {
        throw new Error(`${path}: ${what} '${name}' is not supported by this viewer`);
    };
    (settings.assets.gsplat ?? []).forEach((a, i) => {
        if (!GSPLAT_FORMATS.includes(a.format))
            unsupported('splat format', a.format, `settings.assets.gsplat[${i}].format`);
    });
    const elements = settings.elements ?? {};
    Object.keys(elements).forEach((type) => {
        if (!ELEMENT_TYPES.includes(type)) unsupported('element type', type, 'settings.elements');
    });
    (elements.effect ?? []).forEach((e, i) => {
        if (!EFFECT_TYPES.includes(e.type)) unsupported('effect type', e.type, `settings.elements.effect[${i}].type`);
    });
    (elements.volume ?? []).forEach((v, i) => {
        v.shapes.forEach((shape, j) => {
            if (!VOLUME_SHAPES.includes(shape.shape))
                unsupported('volume shape', shape.shape, `settings.elements.volume[${i}].shapes[${j}].shape`);
        });
    });

    const checkTarget = (target: TrackTarget, names: string[], path: string) => {
        const kind =
            Object.keys(target).find((k) => (TARGET_KINDS as readonly string[]).includes(k)) ??
            Object.keys(target)[0] ??
            '';
        if (!SUPPORTED_TARGET_KINDS.includes(kind)) unsupported('target kind', kind, `${path}.target`);
        if ('setting' in target && !SETTING_VALUES[target.setting])
            unsupported('setting', target.setting, `${path}.target.setting`);
        const known = knownValues(target);
        names.forEach((name) => {
            if (!known?.has(name)) unsupported('value', name, `${path}.values`);
        });
    };
    const checkActions = (list: Action[] | undefined, path: string) => {
        (list ?? []).forEach((a, i) => {
            if (!ACTIONS.includes(a.action)) unsupported('action', a.action, `${path}[${i}]`);
            if (a.action === 'set') checkTarget(a.target, Object.keys(a.values), `${path}[${i}]`);
        });
    };
    const checkEvents = (on: Events<string> | undefined, names: string[], path: string) => {
        Object.entries(on ?? {}).forEach(([name, list]) => {
            if (!names.includes(name)) unsupported('event', name, path);
            checkActions(list, `${path}.${name}`);
        });
    };

    (elements.volume ?? []).forEach((v, i) => checkEvents(v.on, VOLUME_EVENTS, `settings.elements.volume[${i}].on`));
    (elements.annotation ?? []).forEach((a, i) =>
        checkEvents(a.on, ANNOTATION_EVENTS, `settings.elements.annotation[${i}].on`)
    );
    (settings.animations ?? []).forEach((animation, i) => {
        const ap = `settings.animations[${i}]`;
        animation.tracks.forEach((track, j) =>
            checkTarget(track.target, trackValues(track), `${ap}.tracks[${j}]`)
        );
        (animation.markers ?? []).forEach((m, j) => checkActions(m.actions, `${ap}.markers[${j}].actions`));
        checkEvents(animation.on, ANIMATION_EVENTS, `${ap}.on`);
    });
};

/**
 * Validates a v3 document. Shape validation accepts every name a later viewer might add, so
 * published scenes keep loading; `strict` also rejects anything this viewer doesn't support, for
 * producers checking a document before publishing it for this viewer.
 */
const validateV3 = (data: unknown, options: { strict?: boolean } = {}): ExperienceSettingsV3 => {
    const obj = assertObject(data, 'settings');

    if (obj.version !== 3) {
        throw new Error('settings.version must be 3');
    }

    if (obj.baseUrl !== undefined) assertString(obj.baseUrl, 'settings.baseUrl');

    validateAssets(obj.assets, 'settings.assets');
    validateRendering(obj.rendering, 'settings.rendering');
    if (assertArray(obj.looks, 'settings.looks').length === 0) {
        throw new Error('settings.looks must have at least one look');
    }
    validateList(obj.looks, 'settings.looks', validateLook);

    const bg = assertObject(obj.background, 'settings.background');
    assertTuple3(bg.color, 'settings.background.color');
    if (bg.skybox !== undefined) validateSkybox(bg.skybox, 'settings.background.skybox');

    assertArray(obj.nodes, 'settings.nodes');
    validateList(obj.nodes, 'settings.nodes', validateNode);

    if (obj.elements !== undefined) validateElements(obj.elements, 'settings.elements');
    validateList(obj.animations, 'settings.animations', validateAnimation);

    if (obj.start !== undefined) validateStart(obj.start, 'settings.start');
    if (obj.annotationCamera !== undefined) assertIndex(obj.annotationCamera, 'settings.annotationCamera');

    const settings = data as ExperienceSettingsV3;
    validateReferences(settings);
    if (options.strict) checkSupported(settings);

    return settings;
};

export { MAX_VOLUME_SHAPES, aimOrder, annotationCamera, elementName, isKeyed, isLocked, validateV3 };
export type {
    Vec3,
    Named,
    GsplatFormat,
    GsplatAsset,
    Transform,
    CameraPose,
    Asset,
    Assets,
    SceneNode,
    LookAt,
    Action,
    Events,
    Elements,
    Splat,
    SplatTransition,
    HideTransition,
    CameraMode,
    Range,
    OrbitLimits,
    CameraControls,
    Transition,
    Camera,
    Sound,
    Mesh,
    Collision,
    CollisionLighting,
    VolumeShape,
    Volume,
    Effect,
    Annotation,
    AnnotationView,
    TrackTarget,
    Track,
    GeneratedTrack,
    Marker,
    Animation,
    PostEffects,
    Fog,
    Look,
    Rendering,
    SkyboxControls,
    ImageSkybox,
    DynamicSkybox,
    Skybox,
    Start,
    ExperienceSettingsV3
};
