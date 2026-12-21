import { Vec2, Vec3 } from 'playcanvas';
import type { BoundingBox } from 'playcanvas';

import { AnimController } from './cameras/anim-controller';
import type { ViewPose } from './cameras/anim-controller';
import { Camera } from './cameras/camera';
import type { CameraFrame, CameraController } from './cameras/camera';
import { FlyController } from './cameras/fly-controller';
import { FlySource } from './cameras/fly-source';
import { OrbitController } from './cameras/orbit-controller';
import type { TargetSource } from './cameras/target-navigation';
import { WalkController } from './cameras/walk-controller';
import { WalkSource } from './cameras/walk-source';
import type { Collision } from './collision';
import { easeOut, vecToAngles } from './core/math';
import { DEFAULT_CAMERA_FOV } from './schemas/defaults';
import type { CameraControls, Transition } from './settings';
import type { CameraMode, Global } from './types';

// the modes a user can choose; the animation camera is not one
type UserMode = Exclude<CameraMode, 'anim'>;

const aimed = new Vec3();
const toward = new Vec3();

// The view angles looking from one point to another, into `result`; unchanged where they meet
const facing = (from: Vec3, to: Vec3, result: Vec3) => {
    toward.sub2(to, from);
    const length = toward.length();
    return length > 1e-9 ? vecToAngles(result, toward.mulScalar(1 / length)) : result;
};

const tmpCamera = new Camera();
const tmpv = new Vec3();
const tmpv2 = new Vec3();

// A blend without a duration (an annotation's camera, from v2) lasts longer the farther the camera
// travels and turns, between these bounds in seconds. Mode switches and handovers keep the
// quick-start easeOut. The curve does most of its travel in the first half and settles through the
// second, so these allow for the settle.
const BLEND_MIN_DURATION = 1.2;

/** Seconds a mode switch blends over, and so a takeover or a return to the animation. */
const HANDOVER_DURATION = 1;
const BLEND_MAX_DURATION = 2.4;

// How hard a blend's curve settles: higher gets going sooner and settles longer.
const SETTLE_POWER = 5;

// The highest starting slope carried into a move. The curve stays monotonic up to
// SETTLE_POWER, so this is well inside it.
const MAX_START_SLOPE = 3;

// The view turns a little ahead of the travel, finishing at this share of the move, the way
// a camera operator looks toward where they are going before they arrive.
const TURN_LEAD = 0.8;

// A curve from 0 to 1 over the move that starts at `slope` (progress per unit time: 0 starts
// from rest, 1 at the move's average speed), gets going quickly and settles slowly, like a
// hand-held move rather than an even symmetric ramp. It shapes like a critically damped spring,
// but it arrives at exactly zero speed with no deceleration left, where a spring scaled to land
// in a fixed time still has speed to lose and stops abruptly on a long move.
const settleFrom = (slope: number) => (x: number) =>
    1 - Math.pow(1 - x, SETTLE_POWER) * (1 + (SETTLE_POWER - slope) * x);

// Walk mode is only enabled when the scene's horizontal footprint is large
// enough to walk around in. Vertical extent (Y) is irrelevant — a tall but
// narrow scene isn't walkable. Both X and Z ranges must exceed this
// minimum (in metres); below it walk mode is hidden and the viewer falls
// back to fly as the default first-person mode.
const WALK_MIN_HORIZONTAL_RANGE = 5;

// whether a scene is large enough to walk around in, taking its content as real-world scale; XR
// grabbing also tells a scene from an object by it
const isWalkableSize = (bbox: BoundingBox): boolean => {
    const { x, z } = bbox.halfExtents;
    return x * 2 >= WALK_MIN_HORIZONTAL_RANGE && z * 2 >= WALK_MIN_HORIZONTAL_RANGE;
};

const isWalkAllowed = (bbox: BoundingBox, collision: Collision | null): boolean => {
    return !!collision && isWalkableSize(bbox);
};

const createCamera = (position: Vec3, target: Vec3, fov: number) => {
    const result = new Camera();
    result.look(position, target);
    result.fov = fov;
    return result;
};

/**
 * Keeps a world point inside a camera's bounds, moving it to the nearest point inside; `level`
 * moves it only horizontally.
 */
type Bound = (point: Vec3, level: boolean) => void;

/**
 * A camera the user moves: its home, a world-space pose, with what the user may do from it. Built
 * from a document camera and its node's world transform.
 */
type HomeCamera = {
    position: Vec3;
    target: Vec3;
    fov: number;
    controls?: CameraControls;
    bound?: Bound;
};

/**
 * The live camera, as the camera manager needs it: whether it's locked (the view follows its node,
 * {@link CameraManager}'s `lockedPose`), and the camera the user moves, whose controls apply: the
 * live camera itself, or a locked one's takeover. `home` null and locked: a pure cinematic, which
 * input doesn't move. `home` null and not locked: no camera at all, framing the scene. `view`, a
 * world-space pose, is where one the user moves arrives instead of its home, and what its orbit
 * limits are about: an annotation's view. Reset still returns home.
 */
type LiveCamera = {
    home: HomeCamera | null;
    locked: boolean;
    view?: { position: Vec3; target: Vec3; fov: number };
};

/**
 * How the view arrives at a camera. `handover` is the quick blend of a mode switch, as when the
 * user takes over a tour or goes back to it.
 */
type Arrival = Transition | 'handover' | null;

const createFrameCamera = (bbox: BoundingBox, fov: number) => {
    const sceneSize = bbox.halfExtents.length();
    const distance = sceneSize / Math.sin((fov / 180) * Math.PI * 0.5);
    return createCamera(new Vec3(2, 1, 2).normalize().mulScalar(distance).add(bbox.center), bbox.center, fov);
};

class CameraManager {
    update: (deltaTime: number, cameraFrame: CameraFrame) => void;

    /**
     * Makes a camera live, arriving as `arrival` says (null: a cut). A locked one's view follows
     * its node; one the user moves goes to its home in its own mode.
     */
    setCamera: (live: LiveCamera, arrival: Arrival) => void;

    /**
     * Changes the live camera's controls and home without moving the view, for a live edit of the
     * camera that is live.
     */
    updateCamera: (live: LiveCamera) => void;

    /** Starts over from a camera, as the constructor does: it becomes live, and the view cuts to it. */
    restart: (live: LiveCamera) => void;

    /**
     * Called when the user's input on a locked camera hands the view to its takeover camera; the
     * camera manager already applies the takeover's controls.
     */
    onTakeover: () => void = () => undefined;

    /**
     * What the live camera's node looks at, in world space, and its roll; null for none. The
     * user's modes move the camera, and the view turns to it each frame, as a locked camera's does.
     */
    aim: () => { target: Vec3; roll: number } | null = () => null;

    /**
     * Called when the user goes back to the animation from a camera they move (Play, Space, or a
     * write of `cameraMode` to `anim`): returns the locked camera that is live now, or null when no
     * animation can take the view.
     */
    onResume: () => LiveCamera | null = () => null;

    /**
     * Moves the view to a pose in world space, orbiting from there where the current camera
     * offers orbit, without changing the current camera. For authoring tools.
     */
    goto: (position: Vec3, lookAt: Vec3, fov: number, transition?: boolean) => void;

    /** The modes the current camera offers. */
    readonly modes: () => readonly CameraMode[];

    // Re-seed the active controller from the current camera pose and
    // cancel any in-progress transition lerp. Use after externally
    // mutating `camera` and/or `state.cameraMode` to make the change
    // visible instantly.
    snap: () => void;

    // How far the current transition has eased toward its destination, from 0 to 1; 1 when
    // there is none. The annotations time their tooltip to the camera's arrival with it.
    transitionProgress: () => number;

    // The current transition's length in seconds; 0 when there is none
    transitionDuration: () => number;

    // Attach (or clear) collision after construction. The viewer reveals the scene without
    // waiting for collision data, which can be larger than the splats themselves, so this
    // arrives late. It re-tests whether walk mode is allowed, which gates the walk toggle
    // and the mode the camera falls back to when an animation is interrupted.
    setCollision: (collision: Collision | null) => void;

    // Whether the start camera is outside the scene bounds: an object to orbit rather than a
    // scene to be in. XR holds and grabs the splat by the same test
    readonly isObjectExperience: boolean;

    // holds the camera state
    camera = new Camera();

    /**
     * @param global - The viewer's globals.
     * @param bbox - The scene bounds.
     * @param live - The first live camera.
     * @param lockedPose - The live camera's pose in world space while it's locked.
     * @param collision - Collision data, if it has already loaded.
     */
    constructor(
        global: Global,
        bbox: BoundingBox,
        live: LiveCamera,
        lockedPose: () => ViewPose | null,
        collision: Collision | null = null
    ) {
        const { events, state } = global;

        let walkAllowed = isWalkAllowed(bbox, collision);

        const frameCamera = createFrameCamera(bbox, live.home?.fov ?? DEFAULT_CAMERA_FOV);
        const toCamera = (h: HomeCamera | null) => (h ? createCamera(h.position, h.target, h.fov) : frameCamera);
        // the camera the user moves: its pose is the reset target
        let current = live.home;
        // whether the live camera is locked, the view following its node in the `anim` mode
        let locked = live.locked;
        const resetCamera = toCamera(current);
        // where the camera the user moves arrives, and its orbit limits are about: its home, else
        // the view it was given
        const viewOf = (next: LiveCamera) =>
            next.view && next.home ? createCamera(next.view.position, next.view.target, next.view.fov) : null;
        let viewCamera = viewOf(live);

        // object experience starts outside the bounding box. Kept for XR's grab and the default
        // mode of a camera that names none
        const isObjectExperience = !bbox.containsPoint(resetCamera.position);
        this.isObjectExperience = isObjectExperience;

        const controllers = {
            orbit: new OrbitController(),
            fly: new FlyController(),
            walk: new WalkController(),
            anim: new AnimController(lockedPose)
        };

        controllers.orbit.fov = resetCamera.fov;
        controllers.fly.fov = resetCamera.fov;
        controllers.fly.collision = collision;
        controllers.walk.collision = collision;

        const walkSource = new WalkSource();
        const flySource = new FlySource();
        const sourcesByMode: Partial<Record<CameraMode, TargetSource>> = {
            walk: walkSource,
            fly: flySource
        };
        walkSource.onComplete = flySource.onComplete = () => {
            events.fire('navigateComplete');
        };

        const getController = (cameraMode: CameraMode): CameraController => {
            return controllers[cameraMode] as CameraController;
        };

        // the modes the camera the user moves offers (controls.modes), every mode by default; none
        // for a pure cinematic
        const allModes: UserMode[] = ['orbit', 'fly', 'walk'];
        const offered = (): readonly UserMode[] =>
            current ? (current.controls?.modes ?? allModes) : locked ? [] : allModes;
        this.modes = offered;
        const isOffered = (mode: CameraMode) => mode === 'anim' || offered().includes(mode);
        // a locked camera with no takeover: input can't move the view
        const cinematic = () => locked && !current;

        // the mode a camera starts in: its own, else the viewer's choice for the scene
        const defaultMode = (): CameraMode => {
            const named = current?.controls?.mode;
            if (named) return named;
            const preferred: CameraMode = isObjectExperience ? 'orbit' : walkAllowed ? 'walk' : 'fly';
            return isOffered(preferred) ? preferred : (offered()[0] ?? 'orbit');
        };

        // Orbit limits from the camera the user moves, each about the view it arrives at (its
        // home, else the view it was given), so one camera's limits mean the same for every view:
        // pitch is degrees below and above the view's elevation (the engine's pitch is the negated
        // look-down angle, kept within straight up and down), yaw degrees either side of its
        // heading, and distance a factor of its distance from its focus point. Its bounds keep
        // orbit's focus point, and the camera in fly and walk, inside its volume
        const applyConstraints = () => {
            const orbit = current?.controls?.orbit;
            const { controller } = controllers.orbit;
            const view = viewCamera ?? toCamera(current);
            const pitch = orbit?.pitch;
            controller.pitchRange = pitch
                ? new Vec2(Math.max(-90, view.angles.x - pitch[1]), Math.min(90, view.angles.x - pitch[0]))
                : new Vec2(-90, 90);
            const yaw = orbit?.yaw;
            const yaw0 = view.angles.y;
            controller.yawRange = yaw ? new Vec2(yaw0 + yaw[0], yaw0 + yaw[1]) : new Vec2(-Infinity, Infinity);
            const distance = orbit?.distance;
            controller.zoomRange = distance
                ? new Vec2(distance[0] * view.distance, distance[1] * view.distance)
                : new Vec2(0.01, Infinity);
            controllers.orbit.pan = orbit?.pan ?? true;
            const bound = current?.bound ?? null;
            controllers.orbit.bound = bound;
            controllers.fly.bound = bound;
            controllers.walk.bound = bound;
            state.cameraModes = [...offered()];
        };
        applyConstraints();

        // initialize camera mode and initial camera position
        state.cameraMode = locked ? 'anim' : defaultMode();
        this.camera.copy(viewCamera ?? resetCamera);

        const target = new Camera(this.camera); // the active controller updates this
        const from = new Camera(this.camera); // stores the previous camera state during transition

        // null until the first mode change, so the fallback tracks `walkAllowed` if collision
        // attaches before the user has moved
        let fromMode: CameraMode | null = null;

        // tracks the mode to restore when exiting walk
        let preWalkMode: CameraMode = isObjectExperience ? 'orbit' : 'fly';

        // enter the initial controller
        getController(state.cameraMode).onEnter(this.camera);

        // transition state
        let transitionTimer = 1;
        let transitionDuration = 1;
        let transitionEase = easeOut;
        // blends move the view angles directly, on their own curve so the turn can lead the
        // travel; the rest blend through the look-at point
        let transitionTurnEase: ((x: number) => number) | null = null;
        let clearOrbitTargetOnTransitionEnd = false;

        // the camera's speed over the last frame, so a new blend can carry on from
        // the motion it interrupts rather than restart from rest
        let cameraSpeed = 0;
        const lastPosition = this.camera.position.clone();

        // start a new camera transition from the current pose, over `duration` seconds
        const startTransition = (
            duration = HANDOVER_DURATION,
            ease = easeOut,
            turnEase: ((x: number) => number) | null = null
        ) => {
            from.copy(this.camera);
            transitionTimer = 0;
            transitionDuration = duration;
            transitionEase = ease;
            transitionTurnEase = turnEase;
        };

        this.transitionProgress = () => (transitionTimer < 1 ? transitionEase(transitionTimer) : 1);
        this.transitionDuration = () => (transitionTimer < 1 ? transitionDuration : 0);

        this.setCollision = (value: Collision | null) => {
            controllers.fly.collision = value;
            controllers.walk.collision = value;
            walkAllowed = isWalkAllowed(bbox, value);
        };

        this.snap = () => {
            getController(state.cameraMode).onEnter(this.camera);
            target.copy(this.camera);
            transitionTimer = 1;
            global.app.renderNextFrame = true;
        };

        // application update
        this.update = (deltaTime: number, frame: CameraFrame) => {
            const dt = deltaTime;

            // update transition timer
            const prevTransitionTimer = transitionTimer;
            transitionTimer = Math.min(1, transitionTimer + deltaTime / transitionDuration);

            const controller = getController(state.cameraMode);

            sourcesByMode[state.cameraMode]?.update(dt, this.camera, frame);

            // a camera looking at a node faces it whoever moves it: fly and walk head the way it
            // faces, and the view turns to it after the mode moves the camera
            const aim = state.cameraMode === 'anim' ? null : this.aim();
            if (aim) controller.face?.(facing(target.position, aim.target, aimed));
            controller.update(dt, frame, target);
            if (state.cameraMode !== 'anim') {
                if (aim) target.angles.copy(facing(target.position, aim.target, aimed));
                target.roll = aim?.roll ?? 0;
            }

            if (transitionTimer < 1) {
                // lerp away from previous camera during transition
                const t = transitionEase(transitionTimer);
                if (transitionTurnEase) {
                    this.camera.lerpAngles(from, target, t, transitionTurnEase(transitionTimer));
                } else {
                    this.camera.lerp(from, target, t);
                }
            } else {
                this.camera.copy(target);
            }

            if (deltaTime > 0) {
                cameraSpeed = this.camera.position.distance(lastPosition) / deltaTime;
            }
            lastPosition.copy(this.camera.position);

            if (clearOrbitTargetOnTransitionEnd && prevTransitionTimer < 1 && transitionTimer === 1) {
                clearOrbitTargetOnTransitionEnd = false;
                events.fire('orbitTarget:clear');
            }
        };

        // handle input events. A pure cinematic takes none but play and pause
        events.on('inputEvent', (eventName) => {
            if (cinematic() && eventName !== 'playPause') return;
            switch (eventName) {
                case 'frame':
                    events.fire('orbitTarget:clear');
                    state.cameraMode = 'orbit';
                    if (state.cameraMode !== 'orbit') break;
                    controllers.orbit.goto(frameCamera);
                    startTransition();
                    break;
                case 'reset':
                    if (state.cameraMode === 'walk') {
                        walkSource.cancel();
                        events.fire('navTarget:clear');
                        startTransition();
                        controllers.walk.resetToSpawn(target);
                    } else if (state.cameraMode === 'fly') {
                        flySource.cancel();
                        startTransition();
                        controllers.fly.resetToSpawn(target);
                    } else {
                        events.fire('orbitTarget:clear');
                        if (isOffered('orbit')) state.cameraMode = 'orbit';
                        controllers.orbit.goto(resetCamera);
                        startTransition();
                    }
                    break;
                case 'playPause':
                    // the timeline's animation: one driving the view plays in its camera, the
                    // others in every mode
                    if (state.hasAnimation) {
                        if (state.hasSequence || state.cameraMode === 'anim') {
                            state.animationPaused = !state.animationPaused;
                        } else {
                            // from another mode: back to the animation, playing
                            state.cameraMode = 'anim';
                            state.animationPaused = false;
                        }
                    }
                    break;
                case 'requestFirstPerson':
                    // movement input from a non-first-person mode: walk where the scene allows
                    // it, fly otherwise, the same preference as the animation fallback
                    if (walkAllowed && isOffered('walk')) state.cameraMode = 'walk';
                    else if (isOffered('fly')) state.cameraMode = 'fly';
                    break;
                case 'toggleWalk':
                    if (walkAllowed && isOffered('walk')) {
                        if (state.cameraMode === 'walk') {
                            state.cameraMode = preWalkMode;
                        } else {
                            state.cameraMode = 'walk';
                        }
                    }
                    break;
                case 'exitWalk':
                    if (state.cameraMode === 'walk') {
                        state.cameraMode = preWalkMode;
                    }
                    break;
                case 'cancel':
                case 'interrupt':
                    // the user takes over from a locked camera: its takeover's mode applies from
                    // where the view is
                    if (state.cameraMode === 'anim') {
                        events.fire('animation:interrupt');
                        const back = current?.controls?.mode ?? fromMode ?? defaultMode();
                        state.cameraMode = isOffered(back) ? back : defaultMode();
                    }
                    break;
            }
        });

        // the live camera and its controls, without moving the view
        const take = (next: LiveCamera) => {
            current = next.home;
            locked = next.locked;
            resetCamera.copy(toCamera(current));
            viewCamera = viewOf(next);
            applyConstraints();
        };

        // handle camera mode switching
        events.on('cameraMode:changed', (value: CameraMode, prev: CameraMode) => {
            // a mode the camera the user moves doesn't offer, or leaving a pure cinematic: a host's
            // write is undone, and the undo has nothing to exit
            if (value === prev || !isOffered(value) || (prev === 'anim' && cinematic())) {
                if (value !== prev) state.cameraMode = prev;
                return;
            }
            if (prev === 'anim' && locked) {
                // the user takes over: the takeover camera becomes live
                locked = false;
                applyConstraints();
                this.onTakeover();
            } else if (value === 'anim' && !locked) {
                // the user goes back to the animation: its camera becomes live
                const next = this.onResume();
                if (!next) {
                    state.cameraMode = prev;
                    return;
                }
                take(next);
            }

            // Host state writes and the walk toggle must remember the same return mode.
            if (value === 'walk') {
                preWalkMode = prev;
            }
            sourcesByMode[prev]?.cancel();

            // snapshot the current pose before any controller mutation
            startTransition();

            target.copy(this.camera);
            fromMode = prev;

            // exit the old controller
            const prevController = getController(prev);
            prevController.onExit(this.camera);

            // enter new controller
            const newController = getController(value);
            newController.onEnter(this.camera);
        });

        this.restart = (next: LiveCamera) => {
            take(next);
            events.fire('orbitTarget:clear');
            sourcesByMode[state.cameraMode]?.cancel();
            const mode = locked ? 'anim' : defaultMode();
            if (state.cameraMode !== mode) state.cameraMode = mode;
            this.camera.copy(viewCamera ?? resetCamera);
            this.snap();
        };

        this.goto = (position: Vec3, lookAt: Vec3, fov: number, transition = true) => {
            events.fire('orbitTarget:clear');
            if (isOffered('orbit')) state.cameraMode = 'orbit';
            tmpCamera.fov = fov;
            tmpCamera.look(position, lookAt);
            controllers.orbit.goto(tmpCamera);
            if (transition) {
                startTransition();
            } else {
                this.snap();
                target.copy(tmpCamera);
                this.camera.copy(tmpCamera);
            }
        };

        // The live locked camera's view, as a camera
        const lockedCamera = () => {
            const pose = lockedPose();
            if (!pose) {
                tmpCamera.copy(this.camera);
                return tmpCamera;
            }
            tmpCamera.look(pose.position, pose.target);
            tmpCamera.fov = pose.fov;
            return tmpCamera;
        };

        // Places a mode's controller at `dest` without moving the view: orbit about its focus
        // point, fly and walk at its eye. A locked camera's view follows its node anyway
        const enter = (mode: CameraMode, dest: Camera) => {
            if (mode === 'orbit') {
                controllers.orbit.goto(dest);
            } else if (mode === 'fly' || mode === 'walk') {
                const view = new Camera(this.camera);
                controllers[mode].fov = dest.fov;
                this.camera.copy(dest);
                controllers[mode].onEnter(this.camera);
                this.camera.copy(view);
            }
        };

        // Blends the view to `dest` over `duration` seconds, or longer for a longer move: travel
        // relative to the scene's size, plus how far the view turns. It carries on from the
        // camera's current speed, and the view turns a little ahead of the travel
        const blendTo = (dest: Camera, duration?: number) => {
            const travel = this.camera.position.distance(dest.position);
            const sceneSize = Math.max(bbox.halfExtents.length(), 1e-3);
            this.camera.calcFocusPoint(tmpv);
            tmpv.sub(this.camera.position).normalize();
            dest.calcFocusPoint(tmpv2);
            tmpv2.sub(dest.position).normalize();
            const turn = Math.acos(Math.max(-1, Math.min(1, tmpv.dot(tmpv2)))) / Math.PI;
            const time =
                duration ??
                Math.max(
                    BLEND_MIN_DURATION,
                    Math.min(BLEND_MAX_DURATION, BLEND_MIN_DURATION + (0.8 * travel) / sceneSize + 0.6 * turn)
                );

            // start at the camera's current speed, as a share of this move's average speed
            const slope = travel > 1e-6 ? Math.min(MAX_START_SLOPE, (cameraSpeed * time) / travel) : 0;

            const travelEase = settleFrom(slope);
            const turnEase = settleFrom(slope * TURN_LEAD);
            startTransition(time, travelEase, (x) => turnEase(Math.min(1, x / TURN_LEAD)));
        };

        this.setCamera = (next: LiveCamera, arrival: Arrival) => {
            take(next);
            events.fire('orbitTarget:clear');
            sourcesByMode[state.cameraMode]?.cancel();
            const mode = locked ? 'anim' : defaultMode();
            const changed = state.cameraMode !== mode;
            // a change of mode starts the handover blend, from the view as it is
            state.cameraMode = mode;
            const dest = locked ? lockedCamera() : (viewCamera ?? resetCamera);
            enter(mode, dest);
            if (arrival === 'handover') {
                if (!changed) startTransition();
            } else if (arrival?.type === 'blend' && arrival.duration !== 0) {
                blendTo(dest, arrival.duration);
            } else {
                // a cut, as the middle of a fade is
                if (mode === 'anim') controllers.anim.onEnter(this.camera);
                else this.camera.copy(dest);
                target.copy(this.camera);
                transitionTimer = 1;
                global.app.renderNextFrame = true;
            }
        };

        this.updateCamera = (next: LiveCamera) => {
            take(next);
            // a camera locked or freed, or the mode outside what it now offers
            if (locked && state.cameraMode !== 'anim') state.cameraMode = 'anim';
            else if (!locked && (state.cameraMode === 'anim' || !isOffered(state.cameraMode))) {
                state.cameraMode = defaultMode();
            }
        };

        // handle user picking in the scene
        events.on('pick', (position: Vec3) => {
            // switch to orbit camera on pick
            state.cameraMode = 'orbit';
            if (state.cameraMode !== 'orbit') return;

            // construct camera
            tmpCamera.copy(this.camera);
            tmpCamera.look(this.camera.position, position);

            controllers.orbit.goto(tmpCamera);
            startTransition();
            clearOrbitTargetOnTransitionEnd = true;
        });

        // tap-to-navigate: start auto-driving the active mode toward a picked position
        events.on('navigateTo', (position: Vec3, normal: Vec3, speedMul = 1) => {
            const source = sourcesByMode[state.cameraMode];
            if (source) {
                source.navigateTo(position, speedMul);
                events.fire('navTarget:set', position, normal);
            }
        });

        // cancel any active auto-navigation in the current mode
        events.on('navigateCancel', () => {
            sourcesByMode[state.cameraMode]?.cancel();
            events.fire('navTarget:clear');
        });

        events.on('navigateComplete', () => {
            events.fire('navTarget:clear');
        });
    }
}

export type { Arrival, Bound, HomeCamera, LiveCamera };
export { CameraManager, HANDOVER_DURATION, isWalkAllowed };
