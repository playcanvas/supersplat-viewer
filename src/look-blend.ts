import type { Look, PostEffects } from './settings';

const mix = (a: number, b: number, t: number) => a + (b - a) * t;

// Grading that changes nothing: what an effect switched off blends from or to
const NEUTRAL_GRADING = { brightness: 1, contrast: 1, saturation: 1, tint: [1, 1, 1] as [number, number, number] };

/**
 * A look partway from one to another, as the frame shows it while the view blends between cameras.
 * An effect on in either look is on through the blend, one switched off counting as the effect at
 * no strength (grading at no change), so it fades in or out rather than popping. Settings that only
 * shape an effect (bloom's blur, the vignette's edges) come from the look it's on in, blending when
 * it's on in both; bloom's blur, a whole number of levels, switches halfway, as tone mapping does.
 *
 * @param from - The look blended from.
 * @param to - The look blended to.
 * @param t - How far, 0 to 1.
 * @returns The look between.
 */
const blendLooks = (from: Look, to: Look, t: number): Look => {
    const a = from.postEffects;
    const b = to.postEffects;
    const half = t < 0.5;
    // a shaping setting: the side's that has the effect on, else blended
    const shape = (aOn: boolean, bOn: boolean, x: number, y: number) => (aOn && bOn ? mix(x, y, t) : aOn ? x : y);
    const ga = a.grading.enabled ? a.grading : NEUTRAL_GRADING;
    const gb = b.grading.enabled ? b.grading : NEUTRAL_GRADING;
    const postEffects: PostEffects = {
        sharpness: {
            enabled: a.sharpness.enabled || b.sharpness.enabled,
            amount: mix(a.sharpness.enabled ? a.sharpness.amount : 0, b.sharpness.enabled ? b.sharpness.amount : 0, t)
        },
        bloom: {
            enabled: a.bloom.enabled || b.bloom.enabled,
            intensity: mix(a.bloom.enabled ? a.bloom.intensity : 0, b.bloom.enabled ? b.bloom.intensity : 0, t),
            blurLevel:
                a.bloom.enabled && b.bloom.enabled
                    ? half
                        ? a.bloom.blurLevel
                        : b.bloom.blurLevel
                    : a.bloom.enabled
                      ? a.bloom.blurLevel
                      : b.bloom.blurLevel
        },
        grading: {
            enabled: a.grading.enabled || b.grading.enabled,
            brightness: mix(ga.brightness, gb.brightness, t),
            contrast: mix(ga.contrast, gb.contrast, t),
            saturation: mix(ga.saturation, gb.saturation, t),
            tint: [mix(ga.tint[0], gb.tint[0], t), mix(ga.tint[1], gb.tint[1], t), mix(ga.tint[2], gb.tint[2], t)]
        },
        vignette: {
            enabled: a.vignette.enabled || b.vignette.enabled,
            intensity: mix(
                a.vignette.enabled ? a.vignette.intensity : 0,
                b.vignette.enabled ? b.vignette.intensity : 0,
                t
            ),
            inner: shape(a.vignette.enabled, b.vignette.enabled, a.vignette.inner, b.vignette.inner),
            outer: shape(a.vignette.enabled, b.vignette.enabled, a.vignette.outer, b.vignette.outer),
            curvature: shape(a.vignette.enabled, b.vignette.enabled, a.vignette.curvature, b.vignette.curvature)
        },
        fringing: {
            enabled: a.fringing.enabled || b.fringing.enabled,
            intensity: mix(
                a.fringing.enabled ? a.fringing.intensity : 0,
                b.fringing.enabled ? b.fringing.intensity : 0,
                t
            )
        }
    };
    return { tonemapping: half ? from.tonemapping : to.tonemapping, postEffects };
};

export { blendLooks };
