import type { EffectType } from './registry';

/**
 * Hides the gaussians in its volume, by its transition across the falloff, as a splat's
 * transition hides it over time: `v0` is the transition (its kind, softness, scatter distance and
 * grain; `shaders.ts`). Gone at full weight. A cut (kind 4) fades only the gaussians wholly on the
 * side it cuts away, by its strength; those crossing its surface are cut in the fragment stage.
 */
const hide: EffectType = {
    name: 'hide',
    opacity: {
        glsl: 'return alpha * (v0.x > 3.5 ? hideCut(k, p) : hideShown(w, v0, p, seed));',
        wgsl: 'return alpha * select(hideShown(w, v0, p, seed), hideCut(k, p), v0.x > 3.5);'
    },
    center: {
        glsl: 'return hideOffset(w, v0, seed);',
        wgsl: 'return hideOffset(w, v0, seed);'
    }
};

export { hide };
