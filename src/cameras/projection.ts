import { math } from 'playcanvas';
import type { CameraComponent } from 'playcanvas';

const referenceAspect = 16 / 9;

const applyViewerFov = (camera: CameraComponent, fov: number, width: number, height: number) => {
    // Keep the authored framing in the centre of wide displays and reveal more
    // at the sides. Standard landscape and portrait use the existing framing.
    if (width > height * referenceAspect) {
        camera.horizontalFov = false;
        camera.fov = 2 * Math.atan(Math.tan(fov * math.DEG_TO_RAD * 0.5) / referenceAspect) * math.RAD_TO_DEG;
    } else {
        camera.horizontalFov = width > height;
        camera.fov = fov;
    }
};

export { applyViewerFov };
