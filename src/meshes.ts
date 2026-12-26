import { Asset, BLEND_NONE, BLEND_NORMAL, BLEND_PREMULTIPLIED, DITHER_BLUENOISE, StandardMaterial } from 'playcanvas';
import type { AppBase, Entity, RenderComponent } from 'playcanvas';

import type { ProbeLighting } from './lighting/probe-lighting';
import type { AssetResolver } from './scene/assets';
import type { SceneGraph } from './scene/scene-graph';
import type { ExperienceSettings, Mesh } from './settings';

/** A mesh element's glb: its container asset as it loads, then the entity drawing it. */
type Slot = {
    url: string;
    asset: Asset | null;
    entity: Entity | null;
};

// A semi-transparent material renders opaque with its opacity dithered, writing depth, so the
// splats, drawn after the opaque scene, test against it and show through its holes: correct
// depth order in both splat renderers, with nothing blended and the mesh's colour staying linear.
// Its materials are the glb's own, shared by its instances, so each is switched once.
const ditherTransparency = (material: unknown) => {
    if (!(material instanceof StandardMaterial)) return;
    if (material.blendType !== BLEND_NORMAL && material.blendType !== BLEND_PREMULTIPLIED) return;
    material.blendType = BLEND_NONE;
    material.opacityDither = DITHER_BLUENOISE;
    material.depthWrite = true;
    material.update();
};

/**
 * The document's meshes: each loads its glb as a container and draws an instance of it under its
 * node's entity, with the glb's own materials, so its node places it. Its animations don't play,
 * and the picker passes through it to the splats.
 */
class Meshes {
    private slots: (Slot | null)[] = [];

    private meshes: readonly Mesh[] = [];

    constructor(
        private app: AppBase,
        private resolveAsset: AssetResolver,
        private graph: SceneGraph,
        private lighting: ProbeLighting | null = null
    ) {}

    /** Takes the document's meshes: a mesh whose file changed loads the new one; others stay. */
    apply(settings: ExperienceSettings) {
        const meshes = settings.elements?.mesh ?? [];
        const assets = settings.assets.mesh ?? [];
        for (let i = meshes.length; i < this.slots.length; i++) this.release(i);
        this.slots.length = meshes.length;
        meshes.forEach((mesh, index) => {
            const url = assets[mesh.mesh]?.url ?? '';
            let slot = this.slots[index] ?? null;
            if (slot && slot.url !== url) {
                this.release(index);
                slot = null;
            }
            this.slots[index] = slot ?? (url ? this.load(url) : null);
        });
        this.meshes = meshes;
        this.place();
    }

    /**
     * A mesh element's entity, once its glb has loaded; else null.
     *
     * @param index - Index into `elements.mesh`.
     * @returns The entity, under its node.
     */
    entity(index: number): Entity | null {
        return this.slots[index]?.entity ?? null;
    }

    destroy() {
        this.slots.forEach((_, index) => this.release(index));
        this.slots.length = 0;
    }

    // Loads a glb, resolved as the document's other assets are, for a slot that may be released
    // before it lands
    private load(url: string): Slot {
        const slot: Slot = { url, asset: null, entity: null };
        const live = () => this.slots.includes(slot);
        this.resolveAsset.resolve(url).then(
            (resolved) => {
                if (!live()) return;
                const asset = new Asset(url, 'container', { url: resolved });
                slot.asset = asset;
                asset.once('load', () => {
                    if (!live()) return;
                    const resource = asset.resource as { instantiateRenderEntity(): Entity };
                    slot.entity = resource.instantiateRenderEntity();
                    // the picker finds splats: its pass would read a mesh's own shading as depth
                    for (const render of slot.entity.findComponents('render') as RenderComponent[]) {
                        for (const instance of render.meshInstances) {
                            instance.pick = false;
                            ditherTransparency(instance.material);
                        }
                    }
                    // lit by probes of its own where the scene has lighting voxels
                    this.lighting?.add(slot.entity);
                    this.place();
                });
                asset.once('error', (err: string) => {
                    if (live()) console.warn(`Failed to load mesh ${url}:`, err);
                });
                this.app.assets.add(asset);
                this.app.assets.load(asset);
            },
            (err: Error) => {
                if (live()) console.warn(`Failed to load mesh ${url}:`, err);
            }
        );
        return slot;
    }

    private release(index: number) {
        const slot = this.slots[index];
        if (!slot) return;
        this.slots[index] = null;
        if (slot.entity) this.lighting?.remove(slot.entity);
        slot.entity?.destroy();
        if (slot.asset) {
            this.app.assets.remove(slot.asset);
            slot.asset.unload();
        }
    }

    // Each loaded mesh under its node's entity
    private place() {
        this.slots.forEach((slot, index) => {
            const entity = slot?.entity;
            if (!entity) return;
            const node = this.graph.entity(this.meshes[index].node);
            if (entity.parent !== node) {
                entity.parent?.removeChild(entity);
                node.addChild(entity);
            }
        });
        this.app.renderNextFrame = true;
    }
}

export { Meshes };
