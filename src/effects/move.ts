import type { EffectType } from './registry';

/**
 * Carries the gaussians in its volume as its node moves from where it rests: `v0` is the node's turn
 * from rest (a quaternion, x y z w, w at least 0) and `v1` its offset (xyz), in world space, so a
 * gaussian at `p` goes to `v1 + turn(p)` and turns with it, partway by the weight (the falloff
 * bending it, a moved part tearing nowhere).
 */
const move: EffectType = {
    name: 'move',
    center: {
        glsl: 'return w * (v1.xyz + effectQuatRotate(v0, p) - p);',
        wgsl: 'return w * (v1.xyz + effectQuatRotate(v0, p) - p);'
    },
    rotation: {
        glsl: 'return normalize(mix(vec4(0.0, 0.0, 0.0, 1.0), v0, w));',
        wgsl: 'return normalize(mix(vec4f(0.0, 0.0, 0.0, 1.0), v0, w));'
    }
};

export { move };
