// Splat opacity: each splat element's opacity scales its gaussians' alpha
// (gaussian-modifiers-design.md, §5 and §10). Nothing is installed until an opacity between 0 and
// 1 is shown, so a document whose splats are all opaque renders exactly as before.
//
// The engine's renderer draws every splat with one material, so per element values are looked up
// by an id per gaussian: a copy-stage modifier on each splat writes its element's index into an
// extra work-buffer stream as gaussians arrive (streamed detail levels inherit it), and a
// render-stage chunk scales alpha by that element's entry in a uniform array, every frame, with
// nothing copied again. The stochastic renderer reads each file in place and dispatches per file,
// so it takes the opacity per file instead (`of`).
//
// Scaling each gaussian's alpha isn't a linear fade: where gaussians overlap, coverage holds near
// solid until the opacity is low. The curve below bends it closer to linear; a per-pixel
// screen-door, which is linear by construction, can replace it without changing the rest.
import type { AppBase, GraphNode, GSplatComponent } from 'playcanvas';

/** Elements with their own opacity; later ones are drawn at full opacity on the engine's path. */
const MAX_ELEMENTS = 128;

/** PIXELFORMAT_R32U, which the engine doesn't export by name in every build. */
const PIXELFORMAT_R32U = 37;

// the alpha scale an opacity draws with: overlapping gaussians hold coverage near solid until
// their alpha is small, so the scale falls exponentially (fitted on the toy cat, 2026-12-11:
// coverage 0.89, 0.6, 0.25 and 0.12 at 0.75, 0.5, 0.25 and 0.1); 1 at 1, and 0 hides
const alphaScale = (opacity: number) => (opacity >= 1 ? 1 : Math.exp(-5 * (1 - Math.max(opacity, 0))));

const copyGlsl = /* glsl */ `
uniform float uSplatElement;
void modifySplatCenter(inout vec3 center) {}
void modifySplatRotationScale(vec3 originalCenter, vec3 modifiedCenter, inout vec4 rotation, inout vec3 scale) {}
void modifySplatColor(vec3 center, inout vec4 color) {
    writeSplatElement(uvec4(uint(uSplatElement), 0u, 0u, 0u));
}
`;

const copyWgsl = /* wgsl */ `
uniform uSplatElement: f32;
fn modifySplatCenter(center: ptr<function, vec3f>) {}
fn modifySplatRotationScale(originalCenter: vec3f, modifiedCenter: vec3f, rotation: ptr<function, vec4f>, scale: ptr<function, vec3f>) {}
fn modifySplatColor(center: vec3f, color: ptr<function, vec4f>) {
    writeSplatElement(vec4u(u32(uniform.uSplatElement), 0u, 0u, 0u));
}
`;

const renderGlsl = /* glsl */ `
uniform vec4 uSplatAlpha[${MAX_ELEMENTS / 4}];
void modifySplatCenter(inout vec3 center) {}
void modifySplatRotationScale(vec3 originalCenter, vec3 modifiedCenter, inout vec4 rotation, inout vec3 scale) {}
void modifySplatColor(vec3 center, inout vec4 color) {
    uint element = loadSplatElement().x;
    if (element < ${MAX_ELEMENTS}u) color.a *= uSplatAlpha[element >> 2u][element & 3u];
}
`;

const renderWgsl = /* wgsl */ `
uniform uSplatAlpha: array<vec4f, ${MAX_ELEMENTS / 4}>;
fn modifySplatCenter(center: ptr<function, vec3f>) {}
fn modifySplatRotationScale(originalCenter: vec3f, modifiedCenter: vec3f, rotation: ptr<function, vec4f>, scale: ptr<function, vec3f>) {}
fn modifySplatColor(center: vec3f, color: ptr<function, vec4f>) {
    let element = loadSplatElement().x;
    if (element < ${MAX_ELEMENTS}u) {
        (*color).a = (*color).a * uniform.uSplatAlpha[element >> 2u][element & 3u];
    }
}
`;

class SplatOpacity {
    private app: AppBase;

    /** Every loaded splat by its element index: each needs its modifier once installed. */
    private loaded: () => Iterable<[number, GSplatComponent]>;

    /** Each element's alpha scale, as the render-stage chunk reads it. */
    private alpha = new Float32Array(MAX_ELEMENTS).fill(1);

    /** Each splat entity's alpha scale, for the renderer that takes it per file. */
    private byNode = new WeakMap<GraphNode, number>();

    /** The element index each component's modifier writes, once it has one. */
    private elements = new WeakMap<GSplatComponent, number>();

    private installed = false;

    /** Called when a shown opacity changes, for a renderer whose history must know. */
    onChange: (() => void) | null = null;

    constructor(app: AppBase, loaded: () => Iterable<[number, GSplatComponent]>) {
        this.app = app;
        this.loaded = loaded;
    }

    /**
     * Shows a splat element at an opacity.
     *
     * @param index - Index into `elements.splat`.
     * @param opacity - 0 to 1; 0 is the caller's to hide by disabling the entity.
     * @param component - The element's splat, if it has loaded; each loaded one is shown here once
     * it has loaded, so its gaussians are copied with its index.
     */
    set(index: number, opacity: number, component: GSplatComponent | null) {
        const scale = alphaScale(opacity);
        if (scale < 1 && opacity > 0) this.install();
        const node = component?.entity;
        const changed =
            (index < MAX_ELEMENTS && this.alpha[index] !== scale) || (node && this.byNode.get(node) !== scale);
        if (node) this.byNode.set(node, scale);
        if (index < MAX_ELEMENTS) this.alpha[index] = scale;
        if (this.installed) {
            if (component) this.attach(index, component);
            const material = this.app.scene.gsplat.material;
            material.setParameter('uSplatAlpha[0]', this.alpha);
            material.update();
        }
        if (changed) {
            this.app.renderNextFrame = true;
            this.onChange?.();
        }
    }

    /**
     * A splat entity's alpha scale; 1 for one never shown at a lower opacity.
     *
     * @param node - The entity a splat's files belong to.
     * @returns The scale its gaussians' alpha draws with.
     */
    of(node: GraphNode) {
        return this.byNode.get(node) ?? 1;
    }

    // The element-id stream, the render-stage chunk and every loaded splat's modifier, once: a
    // splat copied without one would read another element's opacity
    private install() {
        if (this.installed) return;
        this.installed = true;
        const { gsplat } = this.app.scene;
        gsplat.format.addExtraStreams([{ name: 'splatElement', format: PIXELFORMAT_R32U }]);
        const material = gsplat.material;
        material.shaderChunks.glsl.set('gsplatModifyVS', renderGlsl);
        material.shaderChunks.wgsl.set('gsplatModifyVS', renderWgsl);
        for (const [index, component] of this.loaded()) this.attach(index, component);
    }

    // A component's modifier, writing its element's index as its gaussians are copied; copied
    // again only when the index changes
    private attach(index: number, component: GSplatComponent) {
        const had = this.elements.get(component);
        if (had === index) return;
        this.elements.set(component, index);
        component.setParameter('uSplatElement', index);
        if (had === undefined) {
            component.setWorkBufferModifier({ glsl: copyGlsl, wgsl: copyWgsl });
        } else {
            component.workBufferUpdate = 1; // WORKBUFFER_UPDATE_ONCE
        }
    }
}

export { SplatOpacity };
