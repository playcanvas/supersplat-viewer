import type { EffectType } from './registry';

/**
 * Hides the gaussians in its volume, by its transition across the falloff, as a splat's
 * transition hides it over time: `v0` is the transition (its kind, softness, scatter distance and
 * grain; `shaders.ts`). Gone at full weight.
 */
const hide: EffectType = {
    name: 'hide',
    opacity: {
        glsl: 'return alpha * hideShown(w, v0, p, seed);',
        wgsl: 'return alpha * hideShown(w, v0, p, seed);'
    },
    center: {
        glsl: 'return hideOffset(w, v0, seed);',
        wgsl: 'return hideOffset(w, v0, seed);'
    }
};

export { hide };
