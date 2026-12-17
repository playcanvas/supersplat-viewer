import { CameraFrameEffect, COMPOSESLOT_OUTPUT } from 'playcanvas';
import type { GraphicsDevice } from 'playcanvas';

import { isKeyed } from './settings';
import type { ExperienceSettings } from './settings';

// A camera's fade (0 clear, 1 black), a post effect: CameraFrame's compose applies it last, to the
// display-space colour of every pixel (after tone mapping, grading and the other effects), so
// captures and video include it, at no cost beyond the compose. It darkens as a camera does, not
// evenly: half the fade scales the pixel's luminance and half is taken off it, L * (1 - f/2) - f/2,
// and the colour is scaled with it, so shadows reach black first and highlights last, keeping
// their hue. The colour is first held to what the display shows: in high precision a bright sky
// is brighter than white, and would otherwise outlast the fade. A frame showing through a
// transparent canvas keeps its alpha

const glsl = /* glsl */ `
    uniform float cameraFade;

    vec3 applyCameraFade(vec3 color, vec2 uv) {
        color = clamp(color, 0.0, 1.0);
        float l = dot(color, vec3(0.2126, 0.7152, 0.0722));
        float faded = max(l * (1.0 - cameraFade * 0.5) - cameraFade * 0.5, 0.0);
        return l > 0.0 ? color * (faded / l) : vec3(0.0);
    }
`;

const wgsl = /* wgsl */ `
    uniform cameraFade: f32;

    fn applyCameraFade(color: vec3f, uv: vec2f) -> vec3f {
        let f = uniform.cameraFade;
        let c = clamp(color, vec3f(0.0), vec3f(1.0));
        let l = dot(c, vec3f(0.2126, 0.7152, 0.0722));
        let faded = max(l * (1.0 - f * 0.5) - f * 0.5, 0.0);
        return select(vec3f(0.0), c * (faded / max(l, 1e-6)), l > 0.0);
    }
`;

/** The camera fade, as an effect CameraFrame's compose applies. */
class CameraFadeEffect extends CameraFrameEffect {
    private value = 0;

    constructor(device: GraphicsDevice) {
        super(device, 'cameraFade', { slot: COMPOSESLOT_OUTPUT, glsl, wgsl });
        this.setUniform('cameraFade', 0);
    }

    /**
     * How black the frame is: 0 clear, 1 black.
     *
     * @param value - The fade, held within 0 to 1.
     * @returns Whether it changed, so the frame is due to be drawn again.
     */
    set(value: number) {
        const fade = Math.max(0, Math.min(1, value));
        if (fade === this.value) return false;
        this.value = fade;
        this.setUniform('cameraFade', fade);
        return true;
    }
}

// Whether a value is a `set` action writing a camera's fade
const setsFade = (value: Record<string, unknown>) =>
    value.action === 'set' &&
    typeof value.target === 'object' &&
    value.target !== null &&
    'camera' in value.target &&
    typeof value.values === 'object' &&
    value.values !== null &&
    'fade' in value.values;

/**
 * Whether a document fades a camera anywhere: a camera's own fade above 0 or fade transition, a fade track, or a
 * `set` writing one in any event's or marker's actions. Such a document needs CameraFrame, the
 * fade being one of its effects.
 *
 * @param settings - The document.
 * @returns Whether it fades.
 */
const usesFade = (settings: ExperienceSettings) => {
    if (
        settings.elements?.camera?.some(
            (camera) =>
                (camera.fade ?? 0) > 0 || (camera.transition?.type === 'fade' && (camera.transition.duration ?? 0) > 0)
        )
    ) {
        return true;
    }
    if (
        settings.animations?.some((animation) =>
            animation.tracks.some((track) => 'camera' in track.target && isKeyed(track) && 'fade' in track.keyframes.values)
        )
    ) {
        return true;
    }
    // the actions, wherever events and markers keep them
    const visit = (value: unknown): boolean => {
        if (Array.isArray(value)) return value.some(visit);
        if (typeof value !== 'object' || value === null) return false;
        const record = value as Record<string, unknown>;
        return setsFade(record) || Object.values(record).some(visit);
    };
    return visit(settings.elements) || visit(settings.animations);
};

export { CameraFadeEffect, usesFade };
