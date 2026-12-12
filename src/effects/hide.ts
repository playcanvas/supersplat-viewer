import type { EffectType } from './registry';

/** Fades the gaussians in its volume out, as an opacity of `1 - w` would; gone at full weight. */
const hide: EffectType = {
    name: 'hide',
    opacity: {
        glsl: 'return alpha * fadeScale(1.0 - w);',
        wgsl: 'return alpha * fadeScale(1.0 - w);'
    }
};

export { hide };
