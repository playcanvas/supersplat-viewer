import { OrbitController as OrbitControllerPC, Pose, Vec2, Vec3 } from 'playcanvas';

import type { Bound } from '../camera-manager';
import { mod } from '../core/math';

import type { Camera, CameraFrame, CameraController } from './camera';
import { DEFAULT_CONTROLLER_DAMPING } from './camera-utils';

const p = new Pose();
const tmp = new Vec3();

class OrbitController implements CameraController {
    controller: OrbitControllerPC;

    fov = 90;

    /** Whether the user can move the focus point. The current camera's `orbit.pan`. */
    pan = true;

    /** Keeps the focus point inside the camera's bounds, or null. */
    bound: Bound | null = null;

    constructor() {
        this.controller = new OrbitControllerPC();
        this.controller.zoomRange = new Vec2(0.01, Infinity);
        this.controller.pitchRange = new Vec2(-90, 90);
        this.controller.rotateDamping = DEFAULT_CONTROLLER_DAMPING;
        this.controller.moveDamping = DEFAULT_CONTROLLER_DAMPING;
        this.controller.zoomDamping = DEFAULT_CONTROLLER_DAMPING;
    }

    onEnter(camera: Camera): void {
        this._attach(camera);
    }

    update(deltaTime: number, inputFrame: CameraFrame, camera: Camera) {
        if (!this.pan) {
            // keep the zoom, drop the pan
            const { move } = inputFrame.deltas;
            const zoom = move.read()[2];
            move.append([0, 0, zoom]);
        }
        const pose = this.controller.update(inputFrame, deltaTime);
        if (this.bound) {
            // the focus point the user pans, and where it has got to, back inside
            const { _targetRootPose: goal, _rootPose: now } = this.controller as unknown as Record<string, Pose>;
            this.bound(goal.position, false);
            const before = tmp.copy(now.position);
            this.bound(now.position, false);
            if (!before.equals(now.position)) pose.position.add(tmp.sub2(now.position, before));
        }

        camera.position.copy(pose.position);
        camera.angles.copy(pose.angles);
        camera.distance = pose.distance;
        camera.fov = this.fov;
    }

    onExit(_camera: Camera) {
        // no cleanup needed
    }

    goto(camera: Camera) {
        this.fov = camera.fov;
        this._attach(camera);
    }

    private _attach(camera: Camera) {
        p.position.copy(camera.position);
        p.angles.copy(camera.angles);
        // a limited yaw range is absolute, so bring the heading the nearest way round into it
        const { x: min, y: max } = this.controller.yawRange;
        if (Number.isFinite(min) && Number.isFinite(max)) {
            const mid = (min + max) / 2;
            p.angles.y = mid + mod(p.angles.y - mid + 180, 360) - 180;
        }
        p.distance = Math.max(camera.distance, this.controller.zoomRange.x);
        this.controller.attach(p, false);
    }
}

export { OrbitController };
