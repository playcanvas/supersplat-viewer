// Splat transitions and volume effects: one system modifying gaussians
// (gaussian-modifiers-design.md). Nothing is installed until a splat is partway through a
// transition (a fade is its opacity, between 0 and 1) or an effect is in use, so a document with
// neither renders exactly as before.
//
// The engine's renderer draws every splat with one material, so per element and per effect values
// are looked up by a tag on each gaussian: a copy-stage modifier on each splat writes its element's
// index and a bit per effect whose volume it may be in into an extra work-buffer stream as its
// gaussians arrive (streamed detail levels inherit it), and a render-stage chunk applies the
// element's opacity and the tagged effects every frame, with nothing copied again. An effect whose
// volume moves or changes is tested in the render stage while it does, and tagged again once it
// has rested a frame: copying on consecutive frames is ruinous on WebGL2.
//
// Per element and per effect values reach the render stage, and the effect data the copy stage, in
// RGBA32F textures rather than uniform arrays, whose space WebGL2 guarantees little of.
//
// The stochastic renderer reads each file in place and dispatches per file, so it takes the
// opacity and transition per file (`opacityOf`, `transitionOf`) and tests the file's effects every
// frame (`direct`).
//
// Scaling each gaussian's alpha isn't a linear fade: where gaussians overlap, coverage holds near
// solid until the opacity is low. `fadeScale` bends it closer to linear; a per-pixel screen-door,
// which is linear by construction, can replace it without changing the rest.
import { ADDRESS_CLAMP_TO_EDGE, FILTER_NEAREST, Mat4, PIXELFORMAT_RGBA32F, Texture, Vec3 } from 'playcanvas';
import type { AppBase, GraphNode, GSplatComponent } from 'playcanvas';

import { effectType } from './effects/registry';
import type { EffectType } from './effects/registry';
import {
    DATA_SIZE,
    EFFECT_VEC4S,
    ELEMENT_TEXELS,
    MAX_EFFECTS,
    MAX_ELEMENTS,
    SHAPE_CODES,
    SHAPE_VEC4S,
    SHAPES_AT,
    TEXTURE_WIDTH,
    TRANSITION_CODES,
    fadeScale,
    copyGlsl,
    copyWgsl,
    directWgsl,
    renderGlsl,
    renderWgsl
} from './effects/shaders';
import type { Effect, Volume, VolumeShape } from './settings';

/** A hide's transition, as its data gives it (effects/shaders.ts). */
const HIDE_CODES = { fade: 0, dissolve: 1, reveal: 2, scatter: 3 } as const;

/** PIXELFORMAT_RG32U, which the engine doesn't export by name in every build. */
const PIXELFORMAT_RG32U = 43;

/** WORKBUFFER_UPDATE_ONCE: a splat's gaussians copied again, once. */
const WORKBUFFER_UPDATE_ONCE = 1;

// the inputs to an effect's tags: all its data but its amount, the first value, and a wind's time
const TAG_INPUTS = EFFECT_VEC4S * 4;

// where a wind's time is in its data (effects/shaders.ts)
const TIME_AT = 14;

const inverse = new Mat4();

const worldScale = new Vec3();

// A shape's size in the shaders' order: half extents, or radius and height
const shapeSize = (shape: VolumeShape) =>
    shape.shape === 'box'
        ? shape.halfExtents
        : shape.shape === 'sphere'
          ? [shape.radius, 0, 0]
          : [shape.radius, shape.height, 0];

// An RGBA32F texture of `rows` rows of `TEXTURE_WIDTH` texels, read texel by texel
const dataTexture = (app: AppBase, name: string, rows: number) =>
    new Texture(app.graphicsDevice, {
        name,
        width: TEXTURE_WIDTH,
        height: rows,
        format: PIXELFORMAT_RGBA32F,
        mipmaps: false,
        minFilter: FILTER_NEAREST,
        magFilter: FILTER_NEAREST,
        addressU: ADDRESS_CLAMP_TO_EDGE,
        addressV: ADDRESS_CLAMP_TO_EDGE
    });

// Writes values into a texture from its first texel
const upload = (texture: Texture, values: Float32Array) => {
    texture.lock().set(values);
    texture.unlock();
};

/**
 * A splat partway through a transition other than a fade, in world units: its type, its progress
 * 0 to 1 (for a reveal, its front's distance from `origin`), the point a reveal grows from, and its
 * length (a dissolve's grain, a reveal's softness, a scatter's distance).
 */
type SplatTransitionState = {
    type: keyof typeof TRANSITION_CODES;
    progress: number;
    origin: [number, number, number];
    length: number;
};

/** A splat entity's transition texels, as the stochastic renderer's projector takes them. */
type TransitionTexels = { a: Float32Array; b: Float32Array };

const NO_TRANSITION: TransitionTexels = { a: new Float32Array(4), b: new Float32Array(4) };

/** What the stochastic renderer needs to apply effects in its projector. */
type DirectEffects = {
    /** The projector's effect code and a key naming it; null while no effect acts. */
    code(): { key: string; wgsl: string } | null;
    /** The effects acting on a splat entity's gaussians, a bit each. */
    mask(node: GraphNode): number;
    /** The effect data, `EFFECT_VEC4S` vec4s per effect. */
    data(): Float32Array;
};

class GaussianModifiers {
    private app: AppBase;

    /** Every loaded splat by its element index: each needs its modifier once installed. */
    private loaded: () => Iterable<[number, GSplatComponent]>;

    /** A node's entity, by its index into `nodes`. */
    private nodeEntity: (node: number) => GraphNode;

    private installed = false;

    /** The engine material is due its parameters. */
    private dirty = false;

    /** Each element's alpha scale, as the render stage reads it. */
    private alpha = new Float32Array(MAX_ELEMENTS).fill(1);

    /** Each splat entity's alpha scale, for the renderer that takes it per file. */
    private byNode = new WeakMap<GraphNode, number>();

    /** Each element's transition texels (type and progress, then origin and length), as shown. */
    private transitions = new Float32Array(MAX_ELEMENTS * 8);

    /** Each splat entity's transition texels, for the renderer that takes them per file. */
    private transitionByNode = new WeakMap<GraphNode, TransitionTexels>();

    /** Each splat entity's element index, for the effects acting on it. */
    private elementByNode = new WeakMap<GraphNode, number>();

    /** The element index each component's modifier writes, once it has one. */
    private elements = new WeakMap<GSplatComponent, number>();

    private effects: Effect[] = [];

    private volumes: Volume[] = [];

    /** Each effect's volume's shapes of a known kind. */
    private shapes: VolumeShape[][] = [];

    /** Whether each effect acts, as an animation or a `set` wrote it. */
    private switched = new Map<number, boolean>();

    /** The types in use, their index in this list the one in each effect's data. */
    private types: EffectType[] = [];

    /** The projector's effect code for the types in use; null with none. */
    private directCode: { key: string; wgsl: string } | null = null;

    /** The effects in use (a known type in a volume of a known shape), a bit each. */
    private used = 0;

    /** The effects in use and enabled. */
    private active = 0;

    /** The winds in use, which move with time. */
    private windy = 0;

    /** Which effects rest (an authoring tool's choice while editing): a wind resting doesn't act. */
    private resting: (index: number) => boolean = () => false;

    /** The winds' clock, seconds. */
    private clock = performance.now();

    /** The effects tested in the render stage while they move or change, their tags stale. */
    private live = 0;

    /** Frames each live effect has rested. */
    private rested = new Int32Array(MAX_EFFECTS);

    /** The effect data now, for the render stage and the stochastic renderer. */
    private data = new Float32Array(DATA_SIZE * 4);

    /** The effect data as gaussians were last tagged with, for the copy stage. */
    private tagData = new Float32Array(DATA_SIZE * 4);

    /** Each effect's tag inputs last frame, to see it move or change. */
    private tagInputs = new Float32Array(MAX_EFFECTS * TAG_INPUTS);

    /** Each element's effects, a bit each (all of them for one past `MAX_ELEMENTS`). */
    private elementEffects = new Float32Array(MAX_ELEMENTS);

    /** Each element's effects last frame. */
    private prevElementEffects = new Float32Array(MAX_ELEMENTS);

    /** Each element's texel (alpha scale, effects), for the render stage. */
    private splatTex: Texture | null = null;

    /** `data`, for the render stage. */
    private effectTex: Texture | null = null;

    /** `tagData`, for the copy stage. */
    private tagTex: Texture | null = null;

    /** The element texels, built from `alpha`, `elementEffects` and `transitions`. */
    private splatTexels = new Float32Array(MAX_ELEMENTS * ELEMENT_TEXELS * 4);

    /** Called when what's drawn changes, for a renderer whose history must know. */
    onChange: (() => void) | null = null;

    /** For the stochastic renderer's projector. */
    readonly direct: DirectEffects = {
        code: () => this.directCode,
        mask: (node) => {
            const element = this.elementByNode.get(node);
            if (element === undefined) return 0;
            return this.active & (element < MAX_ELEMENTS ? this.elementEffects[element] : this.used);
        },
        data: () => this.data
    };

    constructor(
        app: AppBase,
        loaded: () => Iterable<[number, GSplatComponent]>,
        nodeEntity: (node: number) => GraphNode
    ) {
        this.app = app;
        this.loaded = loaded;
        this.nodeEntity = nodeEntity;
        // after the frame's animations have placed the volumes, before it draws
        app.on('prerender', this.update, this);
        // a frame asked for before the frame draws: a request made as it draws is cleared after
        app.on('update', this.blow, this);
    }

    // A wind blowing asks for every frame
    private blow() {
        if (this.windy & this.active) this.app.renderNextFrame = true;
    }

    destroy() {
        this.app.off('prerender', this.update, this);
        this.app.off('update', this.blow, this);
        this.splatTex?.destroy();
        this.effectTex?.destroy();
        this.tagTex?.destroy();
    }

    /**
     * Shows a splat element at an opacity: how far a fade has shown it.
     *
     * @param index - Index into `elements.splat`.
     * @param opacity - 0 to 1; 0 is the caller's to hide by disabling the entity.
     * @param component - The element's splat, if it has loaded; each loaded one is shown here once
     * it has loaded, so its gaussians are tagged with its index.
     */
    setOpacity(index: number, opacity: number, component: GSplatComponent | null) {
        const scale = fadeScale(opacity);
        if (scale < 1 && opacity > 0) this.install();
        const node = component?.entity;
        const changed =
            (index < MAX_ELEMENTS && this.alpha[index] !== scale) || (node && this.byNode.get(node) !== scale);
        if (node) {
            this.byNode.set(node, scale);
            this.elementByNode.set(node, index);
        }
        if (index < MAX_ELEMENTS) this.alpha[index] = scale;
        if (this.installed && component) this.attach(index, component);
        if (changed) this.changed();
    }

    /**
     * Shows a splat element partway through a transition, or not (a fade is its opacity).
     *
     * @param index - Index into `elements.splat`.
     * @param state - Where its transition is, or null for none under way.
     * @param component - The element's splat, if it has loaded.
     */
    setTransition(index: number, state: SplatTransitionState | null, component: GSplatComponent | null) {
        if (state) this.install();
        const a = [0, 0, state ? TRANSITION_CODES[state.type] : 0, state?.progress ?? 0];
        const b = state ? [...state.origin, state.length] : [0, 0, 0, 0];
        const node = component?.entity;
        if (node) {
            this.transitionByNode.set(node, state ? { a: new Float32Array(a), b: new Float32Array(b) } : NO_TRANSITION);
            this.elementByNode.set(node, index);
        }
        if (index >= MAX_ELEMENTS) return;
        const at = index * 8;
        const changed = [...a, ...b].some((v, i) => this.transitions[at + i] !== v);
        if (!changed) return;
        this.transitions.set(a, at);
        this.transitions.set(b, at + 4);
        if (this.installed && component) this.attach(index, component);
        this.changed();
    }

    /**
     * A splat entity's transition texels; none for one not partway through one.
     *
     * @param node - The entity a splat's files belong to.
     * @returns Its type and progress, then its origin and length.
     */
    transitionOf(node: GraphNode) {
        return this.transitionByNode.get(node) ?? NO_TRANSITION;
    }

    /**
     * A splat entity's alpha scale; 1 for one never shown at a lower opacity.
     *
     * @param node - The entity a splat's files belong to.
     * @returns The scale its gaussians' alpha draws with.
     */
    opacityOf(node: GraphNode) {
        return this.byNode.get(node) ?? 1;
    }

    /**
     * The document's effects and the volumes they act in. Those past `MAX_EFFECTS`, of an unknown
     * type, or in a volume of an unknown shape do nothing.
     *
     * @param effects - `elements.effect`.
     * @param volumes - `elements.volume`.
     */
    setEffects(effects: Effect[], volumes: Volume[]) {
        this.effects = effects;
        this.volumes = volumes;
        const types: EffectType[] = [];
        let used = 0;
        let windy = 0;
        this.data.fill(0);
        this.shapes = [];
        effects.slice(0, MAX_EFFECTS).forEach((effect, k) => {
            const type = effectType(effect.type);
            const shapes = (volumes[effect.volume]?.shapes ?? []).filter((shape) => shape.shape in SHAPE_CODES);
            if (!type || !shapes.length) return;
            used |= 1 << k;
            this.shapes[k] = shapes;
            if (!types.includes(type)) types.push(type);
            // the falloff and the shapes' transforms and sizes each frame, in world units
            const b = k * EFFECT_VEC4S * 4;
            this.data.set([0, 0, effect.invert ? 1 : 0, types.indexOf(type)], b);
            this.data[b + 12] = shapes.length;
            if (type.name === 'wind') {
                // a wind's heading, speeds, gust and flutter here; its lengths and time each frame
                const heading = ((effect.direction ?? 0) * Math.PI) / 180;
                this.data.set([Math.cos(heading), Math.sin(heading), 0, effect.speed ?? 0.5], b + 4);
                this.data.set([effect.gust ?? 0.5, ((effect.flutter ?? 12) * Math.PI) / 180, effect.flutterSpeed ?? 1.5, 0], b + 8);
                this.data[b + 13] = 1;
                windy |= 1 << k;
            } else {
                // a hide's transition: its kind and softness here, its lengths each frame
                const transition = effect.transition;
                this.data.set([HIDE_CODES[transition?.type ?? 'fade'], transition?.softness ?? 0.2], b + 4);
                this.data[b + 13] = transition?.type === 'scatter' ? 1 : 0;
            }
        });
        this.used = used;
        this.windy = windy;
        // each element's effects: those not limited to some splats, and those naming it
        for (let i = 0; i < MAX_ELEMENTS; i++) {
            let mask = 0;
            for (let k = 0; k < MAX_EFFECTS; k++) {
                const splats = effects[k]?.splats;
                if (used & (1 << k) && (!splats || splats.includes(i))) mask |= 1 << k;
            }
            this.elementEffects[i] = mask;
        }
        const typesChanged = types.length !== this.types.length || types.some((t, i) => t !== this.types[i]);
        this.types = types;
        if (typesChanged) {
            this.directCode = types.length
                ? { key: `fx-${types.map((t) => t.name).join('-')}`, wgsl: directWgsl(types) }
                : null;
        }
        this.writeAmounts();
        if (used) this.install();
        if (this.installed && typesChanged) this.setRenderChunk();
        this.update();
        this.changed();
    }

    /**
     * Switches an effect on or off, as an animation or a `set` wrote it.
     *
     * @param index - Index into `elements.effect`.
     * @param enabled - Whether it acts.
     */
    setEnabled(index: number, enabled: boolean) {
        this.switched.set(index, enabled);
        this.writeAmounts();
        this.changed();
    }

    /**
     * Whether an effect acts, as shown.
     *
     * @param index - Index into `elements.effect`.
     * @returns As an animation or a `set` wrote it, else as the effect is.
     */
    enabled(index: number) {
        return this.switched.get(index) ?? this.effects[index]?.enabled ?? true;
    }

    /**
     * Rests some effects, as an authoring tool lets only some play while editing: a resting wind
     * doesn't act, so its gaussians stay in their own places and frames aren't asked for it.
     * Effects that don't move over time are unaffected.
     *
     * @param resting - Whether an effect, by its index in `elements.effect`, rests.
     */
    setResting(resting: (index: number) => boolean) {
        this.resting = resting;
        this.writeAmounts();
        this.changed();
    }

    /** Every effect back as it is in the document. */
    clearEnabled() {
        this.switched.clear();
        this.writeAmounts();
        this.changed();
    }

    // Each effect's amount, 1 in use and enabled, else 0
    private writeAmounts() {
        let active = 0;
        for (let k = 0; k < MAX_EFFECTS; k++) {
            const on = !!(this.used & (1 << k)) && this.enabled(k) && !(this.windy & (1 << k) && this.resting(k));
            this.data[k * EFFECT_VEC4S * 4] = on ? 1 : 0;
            if (on) active |= 1 << k;
        }
        this.active = active;
    }

    private changed() {
        this.dirty = true;
        this.app.renderNextFrame = true;
        this.onChange?.();
    }

    // Each frame: the volumes' transforms; an effect whose tag inputs changed tested live, and
    // tagged again once it has rested a frame; the material's parameters if anything changed
    private update() {
        if (!this.installed) return;
        if (this.used) {
            for (const [index, component] of this.loaded()) this.elementByNode.set(component.entity, index);
        }
        let moved = 0;
        for (let k = 0; k < MAX_EFFECTS; k++) {
            if (!(this.used & (1 << k))) continue;
            const volume = this.volumes[this.effects[k].volume];
            const b = k * EFFECT_VEC4S * 4;
            // the falloff, a distance in the volume node's space
            const scale = this.nodeEntity(volume.node).getWorldTransform().getScale(worldScale).x;
            const falloff = (volume.falloff ?? 0) * scale;
            this.data[b + 1] = falloff;
            const effect = this.effects[k];
            if (this.windy & (1 << k)) {
                // a wind's sway and leaf size in world units, and its time
                this.data[b + 6] = (effect.strength ?? 0.02) * scale;
                this.data[b + 11] = Math.max(effect.leafSize ?? 0.05, 1e-4) * scale;
                this.data[b + 14] = (performance.now() - this.clock) / 1000;
            } else {
                // a hide's scatter distance and dissolve grain, shares of the falloff
                this.data[b + 6] = (effect.transition?.distance ?? 1) * falloff;
                this.data[b + 7] = (effect.transition?.grain ?? 0) * falloff;
            }
            // each shape's world-to-node rows and size, scaled by its node's world scale so its
            // distances are in world units (scale is uniform)
            this.shapes[k].forEach((shape, j) => {
                const world = this.nodeEntity(shape.node).getWorldTransform();
                const s = world.getScale(worldScale).x;
                inverse.copy(world).invert();
                const m = inverse.data;
                const at = b + (SHAPES_AT + j * SHAPE_VEC4S) * 4;
                for (let row = 0; row < 3; row++) {
                    this.data.set([m[row] * s, m[4 + row] * s, m[8 + row] * s, m[12 + row] * s], at + row * 4);
                }
                const size = shapeSize(shape);
                this.data.set([SHAPE_CODES[shape.shape], size[0] * s, size[1] * s, size[2] * s], at + 12);
            });
            // everything but the amount and a wind's time
            const inputs = k * TAG_INPUTS;
            for (let i = 1; i < TAG_INPUTS; i++) {
                if (i !== TIME_AT) moved |= this.compare(inputs + i, this.data[b + i]) << k;
            }
        }
        for (let i = 0; i < MAX_ELEMENTS; i++) {
            moved |= this.elementEffects[i] ^ this.prevElementEffects[i];
            this.prevElementEffects[i] = this.elementEffects[i];
        }
        moved &= this.used;
        this.live = (this.live | moved) & this.used;
        let retag = false;
        for (let k = 0; k < MAX_EFFECTS; k++) {
            const bit = 1 << k;
            if (!(this.live & bit)) continue;
            if (moved & bit) {
                this.rested[k] = 0;
                continue;
            }
            this.rested[k]++;
            // tagged again the frame it rests, and tested live for that frame, until the copy lands
            if (this.rested[k] === 1) retag = true;
            else this.live &= ~bit;
        }
        if (retag) {
            this.tagData.set(this.data);
            upload(this.tagTex!, this.tagData);
            for (const [index, component] of this.loaded()) {
                this.attach(index, component);
                component.workBufferUpdate = WORKBUFFER_UPDATE_ONCE;
            }
        }
        if (moved) this.dirty = true;
        // a wind blowing (which asks for every frame, see blow): a renderer keeping history starts over
        if (this.windy & this.active) {
            this.dirty = true;
            this.onChange?.();
        }
        if (this.live) {
            this.app.renderNextFrame = true;
            this.dirty = true;
        }
        if (this.dirty) {
            this.dirty = false;
            for (let i = 0; i < MAX_ELEMENTS; i++) {
                const at = i * ELEMENT_TEXELS * 4;
                this.splatTexels.set(this.transitions.subarray(i * 8, i * 8 + 8), at);
                this.splatTexels[at] = this.alpha[i];
                this.splatTexels[at + 1] = this.elementEffects[i];
            }
            upload(this.splatTex!, this.splatTexels);
            upload(this.effectTex!, this.data);
            const material = this.app.scene.gsplat.material;
            material.setParameter('uSplatTex', this.splatTex!);
            material.setParameter('uEffectActive', this.active);
            material.setParameter('uEffectLive', this.live);
            material.setParameter('uEffectTex', this.effectTex!);
            material.update();
            if (moved) this.onChange?.();
        }
    }

    // 1 if a tag input changed, and keeps it
    private compare(i: number, value: number) {
        if (this.tagInputs[i] === value) return 0;
        this.tagInputs[i] = value;
        return 1;
    }

    // The tag stream, the render-stage chunk and every loaded splat's modifier, once: a splat
    // copied without one would read another element's opacity
    private install() {
        if (this.installed) return;
        this.installed = true;
        this.splatTex = dataTexture(this.app, 'SplatModifierElements', (MAX_ELEMENTS * ELEMENT_TEXELS) / TEXTURE_WIDTH);
        this.effectTex = dataTexture(this.app, 'SplatModifierEffects', Math.ceil(DATA_SIZE / TEXTURE_WIDTH));
        this.tagTex = dataTexture(this.app, 'SplatModifierTags', Math.ceil(DATA_SIZE / TEXTURE_WIDTH));
        upload(this.tagTex, this.tagData);
        this.app.scene.gsplat.format.addExtraStreams([{ name: 'splatTag', format: PIXELFORMAT_RG32U }]);
        this.setRenderChunk();
        for (const [index, component] of this.loaded()) this.attach(index, component);
        this.dirty = true;
    }

    private setRenderChunk() {
        const material = this.app.scene.gsplat.material;
        material.shaderChunks.glsl.set('gsplatModifyVS', renderGlsl(this.types));
        material.shaderChunks.wgsl.set('gsplatModifyVS', renderWgsl(this.types));
        this.dirty = true;
    }

    // A component's modifier, tagging its gaussians with its element and effects as they're
    // copied; copied again here only when its index changes
    private attach(index: number, component: GSplatComponent) {
        component.setParameter('uEffectCandidates', index < MAX_ELEMENTS ? this.elementEffects[index] : this.used);
        component.setParameter('uEffectTex', this.tagTex!);
        const had = this.elements.get(component);
        if (had === index) return;
        this.elements.set(component, index);
        component.setParameter('uSplatElement', index);
        if (had === undefined) {
            component.setWorkBufferModifier({ glsl: copyGlsl, wgsl: copyWgsl });
        } else {
            component.workBufferUpdate = WORKBUFFER_UPDATE_ONCE;
        }
    }
}

export { GaussianModifiers };
export type { DirectEffects, SplatTransitionState, TransitionTexels };
