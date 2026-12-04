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
import { easeOut } from './core/math';
import { DEFAULT_CAMERA_FOV } from './schemas/defaults';
import type { CameraConstraints } from './settings';
import type { CameraMode, Global } from './types';

// the modes a user can choose; the animation camera is not one
type UserMode = Exclude<CameraMode, 'anim'>;

const tmpCamera = new Camera();
const tmpv = new Vec3();
const tmpv2 = new Vec3();

// Annotation moves ease in and out, lasting longer the farther the camera travels and turns,
// between these bounds in seconds. Every other transition keeps the quick-start easeOut.
// The curve does most of its travel in the first half and settles through the second, so
// these allow for the settle.
const ANNOTATION_MIN_DURATION = 1.2;
const ANNOTATION_MAX_DURATION = 2.4;

// How hard the annotation move's curve settles: higher gets going sooner and settles longer.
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
 * A camera the user can be handed: a world-space pose, with what the user may do from it. Built
 * from a document camera and its node's world transform.
 */
type HomeCamera = {
    position: Vec3;
    target: Vec3;
    fov: number;
    constraints?: CameraConstraints;
    // the node's uniform world scale, which carries the orbit distance range into world units
    scale: number;
};

/** An annotation to move to, in world space. */
type AnnotationView = {
    position: Vec3;
    view?: { position: Vec3; target: Vec3; fov: number };
};

const createFrameCamera = (bbox: BoundingBox, fov: number) => {
    const sceneSize = bbox.halfExtents.length();
    const distance = sceneSize / Math.sin((fov / 180) * Math.PI * 0.5);
    return createCamera(new Vec3(2, 1, 2).normalize().mulScalar(distance).add(bbox.center), bbox.center, fov);
};

class CameraManager {
    update: (deltaTime: number, cameraFrame: CameraFrame) => void;

    selectAnnotation: (annotation: AnnotationView) => void;

    /**
     * Makes a camera current: moves to its pose and applies its constraints and mode. With
     * `transition` false the move is instant. Null frames the scene, for a document with no
     * camera.
     */
    setCamera: (camera: HomeCamera | null, transition?: boolean) => void;

    /**
     * Changes the current camera's constraints and home pose without moving the camera, for a
     * live edit of the camera that is current.
     */
    updateCamera: (camera: HomeCamera | null) => void;

    /** Enters the animation camera, when an animation drives the view. */
    enterAnim: () => void;

    /**
     * Starts over from a camera, as the constructor does: it becomes current, and the view cuts to
     * its pose in its own mode, or to the animation driving the view.
     */
    restart: (camera: HomeCamera | null, startInAnim: boolean) => void;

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
     * @param home - The start camera, or null to frame the scene (a document with no camera).
     * @param viewPose - The pose of the animation driving the view, in world space, or null when
     * none does.
     * @param startInAnim - Whether an animation drives the view from the start.
     * @param collision - Collision data, if it has already loaded.
     */
    constructor(
        global: Global,
        bbox: BoundingBox,
        home: HomeCamera | null,
        viewPose: () => ViewPose | null,
        startInAnim: boolean,
        collision: Collision | null = null
    ) {
        const { events, state } = global;

        let walkAllowed = isWalkAllowed(bbox, collision);

        const frameCamera = createFrameCamera(bbox, home?.fov ?? DEFAULT_CAMERA_FOV);
        const toCamera = (h: HomeCamera | null) => (h ? createCamera(h.position, h.target, h.fov) : frameCamera);
        // the current camera: its pose is the reset target
        let current = home;
        const resetCamera = toCamera(home);

        // object experience starts outside the bounding box. Kept for XR's grab and the default
        // mode of a camera that names none
        const isObjectExperience = !bbox.containsPoint(resetCamera.position);
        this.isObjectExperience = isObjectExperience;

        const controllers = {
            orbit: new OrbitController(),
            fly: new FlyController(),
            walk: new WalkController(),
            anim: new AnimController(viewPose)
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

        // the modes the current camera offers (constraints.modes), every mode by default
        const allModes: UserMode[] = ['orbit', 'fly', 'walk'];
        const offered = (): readonly UserMode[] => current?.constraints?.modes ?? allModes;
        this.modes = offered;
        const isOffered = (mode: CameraMode) => mode === 'anim' || offered().includes(mode);

        // the mode a camera starts in: its own, else the viewer's choice for the scene
        const defaultMode = (): CameraMode => {
            const named = current?.constraints?.mode;
            if (named) return named;
            const preferred: CameraMode = isObjectExperience ? 'orbit' : walkAllowed ? 'walk' : 'fly';
            return isOffered(preferred) ? preferred : offered()[0];
        };

        // Orbit limits from the current camera: pitch is elevation above the horizon (the
        // engine's pitch is the negated look-down angle), yaw is either side of the camera's view
        // and distance is in the camera node's units
        const applyConstraints = () => {
            const orbit = current?.constraints?.orbit;
            const { controller } = controllers.orbit;
            const pitch = orbit?.pitch;
            controller.pitchRange = pitch ? new Vec2(-pitch[1], -pitch[0]) : new Vec2(-90, 90);
            const yaw = orbit?.yaw;
            const yaw0 = toCamera(current).angles.y;
            controller.yawRange = yaw ? new Vec2(yaw0 + yaw[0], yaw0 + yaw[1]) : new Vec2(-Infinity, Infinity);
            const distance = orbit?.distance;
            const scale = current?.scale ?? 1;
            controller.zoomRange = distance
                ? new Vec2(distance[0] * scale, distance[1] * scale)
                : new Vec2(0.01, Infinity);
            controllers.orbit.pan = orbit?.pan ?? true;
            state.cameraModes = [...offered()];
        };
        applyConstraints();

        // initialize camera mode and initial camera position
        state.cameraMode = startInAnim ? 'anim' : defaultMode();
        this.camera.copy(resetCamera);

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
        // annotation moves blend the view angles directly, on their own curve so the turn can
        // lead the travel; the rest blend through the look-at point
        let transitionTurnEase: ((x: number) => number) | null = null;
        let clearOrbitTargetOnTransitionEnd = false;

        // the camera's speed over the last frame, so a new annotation move can carry on from
        // the motion it interrupts rather than restart from rest
        let cameraSpeed = 0;
        const lastPosition = this.camera.position.clone();

        // start a new camera transition from the current pose, over `duration` seconds
        const startTransition = (duration = 1, ease = easeOut, turnEase: ((x: number) => number) | null = null) => {
            from.copy(this.camera);
            transitionTimer = 0;
            transitionDuration = duration;
            transitionEase = ease;
            transitionTurnEase = turnEase;
        };

        this.transitionProgress = () => (transitionTimer < 1 ? transitionEase(transitionTimer) : 1);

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

            controller.update(dt, frame, target);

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

        // handle input events
        events.on('inputEvent', (eventName) => {
            switch (eventName) {
                case 'frame':
                    events.fire('orbitTarget:clear');
                    state.cameraMode = 'orbit';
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
                    // the user takes the camera: the animation driving the view pauses, and the
                    // current camera's mode applies from where the camera is
                    if (state.cameraMode === 'anim') {
                        events.fire('animation:interrupt');
                        const back = current?.constraints?.mode ?? fromMode ?? defaultMode();
                        state.cameraMode = isOffered(back) ? back : defaultMode();
                    }
                    break;
            }
        });

        // handle camera mode switching
        events.on('cameraMode:changed', (value: CameraMode, prev: CameraMode) => {
            // a mode the current camera doesn't offer, or no animation to enter: a host's write is
            // undone, and the undo has nothing to exit
            if (!isOffered(value) || (value === 'anim' && !viewPose())) {
                state.cameraMode = prev;
                return;
            }
            if (prev === 'anim' && !viewPose() && value === prev) return;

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

        this.enterAnim = () => {
            if (viewPose()) state.cameraMode = 'anim';
        };

        this.restart = (camera: HomeCamera | null, startInAnim: boolean) => {
            current = camera;
            resetCamera.copy(toCamera(camera));
            applyConstraints();
            events.fire('orbitTarget:clear');
            sourcesByMode[state.cameraMode]?.cancel();
            const mode = startInAnim ? 'anim' : defaultMode();
            if (state.cameraMode !== mode) state.cameraMode = mode;
            this.camera.copy(resetCamera);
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

        this.setCamera = (camera: HomeCamera | null, transition = true) => {
            current = camera;
            resetCamera.copy(toCamera(camera));
            applyConstraints();
            events.fire('orbitTarget:clear');
            if (state.cameraMode === 'anim') {
                // an animation keeps the view; the camera's mode applies when the user takes over
                return;
            }
            const mode = defaultMode();
            state.cameraMode = mode;
            if (mode === 'orbit') {
                controllers.orbit.goto(resetCamera);
            } else {
                // fly and walk start from the camera's pose
                this.camera.copy(resetCamera);
                getController(mode).onEnter(this.camera);
            }
            if (transition) {
                startTransition();
            } else {
                this.snap();
                if (mode === 'orbit') target.copy(resetCamera);
                this.camera.copy(resetCamera);
            }
        };

        this.updateCamera = (camera: HomeCamera | null) => {
            current = camera;
            resetCamera.copy(toCamera(camera));
            applyConstraints();
            // keep the mode inside what the camera now offers
            if (!isOffered(state.cameraMode)) state.cameraMode = defaultMode();
        };

        // handle user picking in the scene
        events.on('pick', (position: Vec3) => {
            // switch to orbit camera on pick
            state.cameraMode = 'orbit';

            // construct camera
            tmpCamera.copy(this.camera);
            tmpCamera.look(this.camera.position, position);

            controllers.orbit.goto(tmpCamera);
            startTransition();
            clearOrbitTargetOnTransitionEnd = true;
        });

        this.selectAnnotation = (annotation: AnnotationView) => {
            // without a view, the annotation shows in place
            const initial = annotation.view;
            if (!initial) return;

            events.fire('orbitTarget:clear');

            // switch to orbit camera on pick
            if (isOffered('orbit')) state.cameraMode = 'orbit';

            // construct camera
            tmpCamera.fov = initial.fov;
            tmpCamera.look(initial.position, initial.target);

            // orbit at the annotation's depth along the view rather than about the authored
            // target, which is often a hair in front of the lens or far past the subject. The
            // new focus lies on the same view ray, so the pose is unchanged. An annotation
            // behind the camera keeps the authored target
            tmpCamera.calcFocusPoint(tmpv);
            tmpv.sub(tmpCamera.position).normalize();
            const depth = tmpv2.copy(annotation.position).sub(tmpCamera.position).dot(tmpv);
            if (depth > 1e-3) {
                tmpCamera.distance = depth;
            }

            // longer for a longer move: travel relative to the scene's size, plus how far the
            // view turns
            const travel = this.camera.position.distance(tmpCamera.position);
            const sceneSize = Math.max(bbox.halfExtents.length(), 1e-3);
            this.camera.calcFocusPoint(tmpv);
            tmpv.sub(this.camera.position).normalize();
            tmpCamera.calcFocusPoint(tmpv2);
            tmpv2.sub(tmpCamera.position).normalize();
            const turn = Math.acos(Math.max(-1, Math.min(1, tmpv.dot(tmpv2)))) / Math.PI;
            const duration = Math.max(
                ANNOTATION_MIN_DURATION,
                Math.min(ANNOTATION_MAX_DURATION, ANNOTATION_MIN_DURATION + (0.8 * travel) / sceneSize + 0.6 * turn)
            );

            // start at the camera's current speed, as a share of this move's average speed
            const slope = travel > 1e-6 ? Math.min(MAX_START_SLOPE, (cameraSpeed * duration) / travel) : 0;

            const travelEase = settleFrom(slope);
            const turnEase = settleFrom(slope * TURN_LEAD);
            controllers.orbit.goto(tmpCamera);
            startTransition(duration, travelEase, (x) => turnEase(Math.min(1, x / TURN_LEAD)));
        };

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

export type { AnnotationView, HomeCamera };
export { CameraManager, isWalkAllowed };
