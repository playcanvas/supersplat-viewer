import type { Vec3 } from 'playcanvas';

import type { Camera, CameraFrame, CameraController } from './camera';
import { drainInputFrame } from './camera-utils';

/** The pose of the animation driving the view, in world space. */
type ViewPose = {
    position: Vec3;
    target: Vec3;
    fov: number;
    /** Degrees about the view direction. */
    roll: number;
};

/**
 * The camera of the animation driving the view. The animation player owns the clock and the
 * curves; this follows the pose it reports.
 */
class AnimController implements CameraController {
    private pose: () => ViewPose | null;

    constructor(pose: () => ViewPose | null) {
        this.pose = pose;
    }

    onEnter(camera: Camera): void {
        this.follow(camera);
    }

    update(_deltaTime: number, inputFrame: CameraFrame, camera: Camera) {
        this.follow(camera);
        drainInputFrame(inputFrame);
    }

    onExit(_camera: Camera) {
        // no cleanup needed
    }

    private follow(camera: Camera) {
        const pose = this.pose();
        if (!pose) return;
        camera.look(pose.position, pose.target);
        camera.fov = pose.fov;
        camera.roll = pose.roll;
    }
}

export type { ViewPose };
export { AnimController };
