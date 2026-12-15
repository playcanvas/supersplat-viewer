// The effect types: the one place a type is named (gaussian-modifiers-design.md §4). Each is a
// module declaring what it does to a gaussian, per stage, in GLSL and WGSL; the shaders are
// generated from the types a document uses (`shaders.ts`), so adding a type is adding a module here.
import { hide } from './hide';

/**
 * A stage body: a function body over the stage's arguments, in both shading languages. Bodies run
 * only where the effect's weight `w` (its amount times the volume's falloff weight, inverted if
 * the effect is) is above 0, with the effect's values in `v0` and `v1`, the gaussian's place `p`
 * (where it is before any effect moves it) and its random `seed`, and can call `fadeScale(t)`,
 * the alpha scale that shows a fraction `t` of a gaussian's coverage, and the transition
 * functions (`shaders.ts`).
 */
type StageCode = { glsl: string; wgsl: string };

type EffectType = {
    /** Its name in `elements.effect[].type`. */
    name: string;
    /** `alpha` (0..1) to the gaussian's new alpha, returned: `(alpha, w, v0, v1, p, seed)`. */
    opacity?: StageCode;
    /** How far it moves the gaussian, returned: `(w, v0, v1, p, seed)`. */
    center?: StageCode;
};

const EFFECT_TYPES: readonly EffectType[] = [hide];

const effectType = (name: string) => EFFECT_TYPES.find((type) => type.name === name) ?? null;

export { EFFECT_TYPES, effectType };
export type { EffectType, StageCode };
