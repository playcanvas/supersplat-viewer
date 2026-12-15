// Internal types, plus the public types that reference the engine: `ViewerState`,
// `CaptureOptions` and `ViewerHandle`. The public types that do not reference it live in
// `options.ts`, which stays import-free for the reason given there — moving these in beside
// them would put an engine import into the node-side declarations.

import type { Entity, EventHandler, AppBase } from 'playcanvas';

import type { CaptureResult } from './capture';
import type { Localize } from './localization';
import type { ViewerAssets, ViewerFlags, ViewerStart } from './options';
import type { Quality } from './quality';
import type { Action, Annotation, ExperienceSettings, SceneBounds } from './settings';

/**
 * What fired an event: a volume (`enter`, `exit`, `click`), an annotation (`select`, `deselect`),
 * or an animation (`end`, `interrupt`, and `marker` with the marker's index in its `markers`).
 */
type EventSource = { volume: number } | { annotation: number } | { animation: number; marker?: number };

/**
 * What an authoring tool hides while editing, its own view of the scene: nodes by index, with
 * everything under them, every splat, or every annotation's hotspot.
 */
type EditHidden = { nodes?: readonly number[]; splats?: boolean; annotations?: boolean };

/** Options for {@link ViewerHandle.applySettings}. */
type ApplySettingsOptions = {
    /**
     * Tables whose entries moved rather than changed, so their runtime state resets though the
     * table's length is the same. Without it, a table whose length changes resets every entry,
     * and other changes are property edits.
     */
    remap?: { animations?: boolean };
};

type CameraMode = 'orbit' | 'anim' | 'fly' | 'walk';

type InputMode = 'desktop' | 'touch';

/** Immersive session kind accepted by {@link ViewerHandle.startXR}. */
type XrMode = 'ar' | 'vr';

/**
 * A position of the Quality slider, left to right. Each picks the splat budget from the device
 * class's ladder (desktop 2 / 4 / 8 / 16 million, phones and tablets 1 / 2 / 4 / 8), and on the
 * sorted renderer `performance` also renders at half resolution (the stochastic renderer keeps
 * full resolution). Positions the device cannot hold are listed out of
 * {@link ViewerState.qualityAvailable}.
 */
type QualityLevel = 'performance' | 'default' | 'high' | 'max';

// the createViewer options with every default applied: what the viewer reads at runtime, and
// immutable once it starts. The flags are documented on ViewerFlags
type Config = ViewerAssets &
    Required<Omit<ViewerFlags, 'hpr' | 'aa' | 'budget' | 'lang'>> &
    Pick<ViewerFlags, 'hpr' | 'aa' | 'budget' | 'lang'> & {
        poster?: HTMLImageElement;
        contents: Promise<Response>;
        onInfo?: (() => void) | false;
        start?: ViewerStart;
        annotationContent?: (index: number) => string | Node | null | undefined;
    };

// observable state that can change at runtime
type State = {
    /** True once the first complete frame has rendered. */
    loaded: boolean;
    /**
     * The Quality slider's position: the splat budget, and at `performance` half resolution on the
     * sorted renderer.
     * Persisted in local storage; defaults to `performance` on phones and tablets, `default`
     * elsewhere. A position the device cannot hold falls back to the nearest available below it.
     * An XR session that cannot hold it draws at the nearest it can below, and leaves it unchanged.
     */
    quality: QualityLevel;
    /**
     * The positions the device can hold, in slider order. Read-only: decided from the gpu's
     * storage-binding limit and a memory estimate per position, for both renderers where the
     * stochastic setting can switch between them, so switching never changes the budget.
     */
    qualityAvailable: QualityLevel[];
    /**
     * Performance Mode: draw with the stochastic splat renderer (unsorted, depth-tested splats,
     * temporally accumulated) instead of the engine's sorted one. WebGPU only, and not offered in
     * Quest or Pico browsers, where the toggle has no effect. Persisted; off by default. Switches
     * at runtime.
     */
    performanceMode: boolean;
    /** Content loading progress, 0 to 100. */
    progress: number;
    /** What the user last interacted with, which decides the ui's affordances. */
    inputMode: InputMode;
    /** The active camera controller. `anim` is the authored camera animation. */
    cameraMode: CameraMode;
    /**
     * The camera modes the live camera offers (its `controls.modes`), or a locked one's takeover
     * camera, every mode by default; none for a locked camera without a takeover. Writing
     * `cameraMode` to another is refused.
     */
    cameraModes: Exclude<CameraMode, 'anim'>[];
    /**
     * The live camera, an index into `elements.camera`, or null for none. Read-only: use
     * `setCamera`.
     */
    liveCamera: number | null;
    /** The listed cameras, in settings order, as the camera picker offers them. */
    listedCameras: { index: number; name: string }[];
    /**
     * Whether there is an animation for the timeline to play: the authored camera animation, or
     * the frames of an animated splat sequence ({@link ViewerState.hasSequence}).
     */
    hasAnimation: boolean;
    /**
     * Whether the content is an animated splat sequence (a gsaf file). The timeline plays its
     * frames in every camera mode, and the camera has no animation of its own.
     */
    hasSequence: boolean;
    /** Length of that animation in seconds, or 0. */
    animationDuration: number;
    /** Playhead position in seconds. Read-only: the animation cursor or the sequence owns it. */
    animationTime: number;
    /** Whether the animation is paused. */
    animationPaused: boolean;
    /** Whether an AR session can start, or could after reloading into WebGL. */
    hasAR: boolean;
    /** Whether a VR session can start, or could after reloading into WebGL. */
    hasVR: boolean;
    /** Whether AR can start on the current renderer, without a WebGL reload. */
    canStartAR: boolean;
    /** Whether VR can start on the current renderer, without a WebGL reload. */
    canStartVR: boolean;
    /** Active immersive session kind, or null. Read-only: use `startXR` / `endXR`. */
    xrMode: XrMode | null;
    /** Whether the experience ships collision data, which walk mode needs. */
    hasCollision: boolean;
    /** Whether that collision data can be drawn as a debug overlay. */
    hasCollisionOverlay: boolean;
    /** Whether walk mode is offered: collision data, and a scene big enough to walk in. */
    walkAllowed: boolean;
    /** Draws the collision debug overlay. */
    collisionOverlayEnabled: boolean;
    /** Native fullscreen ownership, or the requested state of the legacy iframe parent bridge. */
    isFullscreen: boolean;
    /** Fades the controls out. The viewer also sets this on an idle timer. */
    controlsHidden: boolean;
    /** Shows the annotation hotspots. Persisted in local storage. */
    showAnnotations: boolean;
    /**
     * The controllable animation the timeline shows, an index into the settings' `animations`, or
     * null for none. The playback controls, {@link ViewerHandle.seek}, `animationPaused` and
     * `animationTime` act on it. Selecting one starts or stops nothing.
     */
    timelineAnimation: number | null;
    /** The controllable animations, in settings order, as the timeline's dropdown lists them. */
    timelineAnimations: { index: number; name: string }[];
    /** Selected annotation's zero-based index in `annotations`, or null. Read-only: use `selectAnnotation`. */
    selectedAnnotation: number | null;
    /** Mouse-look and joystick movement rather than click-to-navigate. Persisted. */
    gamingControls: boolean;
    /**
     * In XR with tracked hands, a left fist held upright for two seconds, the right hand open,
     * puts the scene or object in miniature on top of the fist, like an ice cream in its cone,
     * until the hand opens; with controllers, the left grip squeezed does the same on the
     * controller's top face. Persisted; on by default. The XR menu offers it as Ice Cream.
     */
    iceCream: boolean;
    /**
     * Gates the inputs the dom cannot route by hit-testing, because their listeners sit on
     * `window`: the keyboard (both the engine's source and the viewer's own shortcuts) and the
     * gamepad. Pointer input on the canvas is unaffected. Clear it while your own controls have
     * focus or a modal is open, and to choose which of several viewers the keyboard drives.
     */
    inputEnabled: boolean;
};

// The keys a host may set; every other key reports what the viewer found or is doing.
// `animationTime` is not among them: the camera manager writes it from the animation cursor
// every update, so a host's value would be ignored and then overwritten. ViewerHandle.seek()
// sets the cursor instead.
type WritableStateKey =
    | 'cameraMode'
    | 'quality'
    | 'performanceMode'
    | 'showAnnotations'
    | 'gamingControls'
    | 'iceCream'
    | 'animationPaused'
    | 'timelineAnimation'
    | 'collisionOverlayEnabled'
    | 'controlsHidden'
    | 'inputEnabled';

/**
 * The viewer's state as a host sees it: one observable object, with the keys the viewer owns
 * marked read-only. Writing a read-only key is ignored, and the viewer overwrites it.
 */
type ViewerState = Pick<State, WritableStateKey> & Readonly<Omit<State, WritableStateKey>>;

/** Options for {@link ViewerHandle.captureFrame}. */
type CaptureOptions = {
    /** Animation time to capture at, in seconds. The animation is paused there. */
    time?: number;
    /** Output width in pixels. Defaults to 480. */
    width?: number;
    /** Output height in pixels. Defaults to the width. */
    height?: number;
    /** Supersampling factor, capped at 8. Defaults to 2. */
    supersample?: number;
};

/** What `createViewer` resolves to: one viewer instance. */
type ViewerHandle = {
    /** The engine application, for a host that needs to reach past this api. */
    readonly app: AppBase;
    /** Observable state. Writes to its writable keys take effect at once. */
    readonly state: ViewerState;
    /**
     * Fires `<key>:changed` with `(value, previous)` for every key of {@link ViewerState}. While
     * the experience plays it also fires `event` with `(source, name)` for each event a volume,
     * annotation or animation fires ({@link EventSource}), and `action` with `(action, source)`
     * for each action run, `source` being null for {@link runActions}. `custom` and `openScene`
     * actions do nothing else, for the host to act on.
     */
    readonly events: EventHandler;
    /** Annotation data in settings order, as last applied. Positions are in their node's space. */
    readonly annotations: readonly Readonly<Annotation>[];
    /** The settings last applied: what the viewer shows. */
    readonly settings: Readonly<ExperienceSettings>;
    /**
     * The splat's bounds in world space, once it has loaded; null before. Migrating a v1 or v2
     * document takes them (`importSettings`'s `bounds` input) to place the camera and animation
     * the v2 viewer made up.
     */
    readonly sceneBounds: Readonly<SceneBounds> | null;
    /** Each animation's name, whether it is controllable, and whether it is playing. */
    readonly animations: readonly { name?: string; controllable: boolean; playing: boolean }[];
    /**
     * Apply a v3 settings document. The viewer compares it with the last one applied and updates
     * what changed, keeping runtime state (playback, values set at runtime) across property
     * edits. Sections are compared by reference, so pass immutable updates: a new object for
     * every section that changed, the old one for every section that didn't. Validate untrusted
     * documents first with `validateSettings`.
     */
    applySettings(next: ExperienceSettings, options?: ApplySettingsOptions): void;
    /**
     * Make a camera live, by its index in the settings' `elements.camera` or its name, arriving by
     * its transition: a locked camera's view follows its node, and one the user moves goes to its
     * home in its own mode. The camera already live, or fading in, stays as it is. Requires
     * `state.loaded`.
     */
    setCamera(camera: number | string): void;
    /**
     * Play an animation by index or name. A paused one resumes; a stopped one restarts. Playing a
     * controllable animation selects it in the timeline. Requires `state.loaded`.
     */
    playAnimation(animation: number | string): void;
    /** Stop an animation by index or name; its values stay where they are. Requires `state.loaded`. */
    stopAnimation(animation: number | string): void;
    /**
     * Run actions in order, as an event runs its list (`docs/experience-settings-v3.md` §2.6).
     * Each is reported on `events` as `action`. Actions naming an entry that doesn't exist, and
     * unknown actions, are skipped. Requires `state.loaded`.
     */
    runActions(actions: readonly Action[]): void;
    /**
     * Render the scene, with post effects, into an offscreen supersampled target and return it
     * downsampled to the requested size, as base64. Waits for the first frame, and rejects if
     * the viewer is destroyed before the capture completes. Concurrent calls are serialised,
     * since they share the one camera.
     */
    captureFrame(options?: CaptureOptions): Promise<CaptureResult>;
    /**
     * Seek the animation in seconds, selecting the animation camera without changing its pause
     * state. Repeat tracks wrap; once and ping-pong tracks clamp to their duration. Requires
     * `state.loaded` and `state.hasAnimation`; throws before readiness, after destruction or for
     * non-finite time. Requests a frame but does not wait for rendering to complete.
     */
    seek(time: number): void;
    /**
     * Frame the whole scene, switching to orbit mode. Requires `state.loaded` and throws
     * before readiness or after destruction. Starts a transition without waiting for it.
     */
    frameScene(): void;
    /**
     * Reset the active camera: restore the entry spawn in fly/walk mode, or switch to orbit
     * and restore the authored initial view (scene framing if absent). Requires `state.loaded`
     * and throws before readiness or after destruction. Starts a transition without waiting.
     */
    resetCamera(): void;
    /**
     * Enter walk mode, or return to the mode active before entering it. Does nothing when
     * `state.walkAllowed` is false. Requires `state.loaded` and throws before readiness or
     * after destruction. Pointer lock for gaming controls still requires a user gesture.
     */
    toggleWalk(): void;
    /**
     * Select an annotation by its zero-based index and transition to its camera in orbit mode.
     * Pass null to clear selection without moving the camera. Selecting the same index again
     * navigates again. Works without the built-in UI and preserves annotation visibility and
     * animation pause state. Requires `state.loaded`; throws before readiness, after destruction
     * or for an index that is not an integer in range. Returns without waiting for rendering.
     */
    selectAnnotation(index: number | null): void;
    /**
     * Hold camera-relative movement in fly/walk: x is right, z is forward. Finite axes are
     * clamped to -1..1; (0, 0) stops. Input persists until replaced, a camera/XR mode change,
     * window blur, document visibility change or destruction. Ignored in other modes and XR.
     * Requires `state.loaded`; throws before readiness, after destruction or for non-finite
     * axes. Independent of `gamingControls`, `inputMode` and the keyboard/gamepad input gate.
     */
    setMoveInput(x: number, z: number): void;
    /**
     * Request fullscreen for this viewer's container, so anything the host shows in it stays
     * visible. Call from a user gesture; rejects on browser
     * refusal or destruction. Available before scene loading finishes. Without native support,
     * an iframe sends the legacy parent message and resolves without acknowledgement.
     */
    requestFullscreen(): Promise<void>;
    /** Leave this viewer's fullscreen, leaving other fullscreen elements alone. Rejects after destruction. */
    exitFullscreen(): Promise<void>;
    /**
     * Start AR or VR from a user gesture after `state.loaded`. Requires `canStartAR` / `canStartVR`
     * on the current renderer; the host owns any reload UI. Resolves on session start and rejects
     * on refusal, unavailable XR, an existing/pending session or destruction.
     */
    startXR(mode: XrMode): Promise<void>;
    /** End the active XR session. Idle is a no-op; rejects during startup or after destruction. */
    endXR(): Promise<void>;
    /**
     * Release everything: the engine application, the graphics context, every listener, and the
     * subtree built inside the container. Idempotent, and safe before loading finishes.
     */
    destroy(): void;
};

type Global = {
    app: AppBase;
    settings: ExperienceSettings;
    config: Config;
    state: State;
    events: EventHandler;
    camera: Entity;
    renderer: 'webgl' | 'webgpu'; // actual renderer in use (reflects engine fallback from WebGPU to WebGL2)
    // the element containing the canvas and the ui subtree; every dom lookup, attribute and
    // listener the viewer owns is scoped to it rather than to the document, so two instances
    // can share a page
    root: HTMLElement;
    // the host's element the root is built in (the standalone document's is <body>). Only
    // fullscreen uses it, so a host's own overlays in it stay visible there
    container: HTMLElement;
    // ui string lookup in this instance's locale
    localize: Localize;
    // the budget, renderer and resolution decisions (quality.ts)
    quality: Quality;
};

export {
    ApplySettingsOptions,
    CameraMode,
    InputMode,
    XrMode,
    QualityLevel,
    Config,
    EditHidden,
    EventSource,
    State,
    Global,
    ViewerState,
    CaptureOptions,
    ViewerHandle
};
