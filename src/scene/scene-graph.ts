import { Entity, Quat, Vec3 } from 'playcanvas';
import type { AppBase } from 'playcanvas';

import type { SceneNode } from '../settings';

const tmp = new Vec3();
const quat = new Quat();

/**
 * One entity per document node, parented as the nodes' `children` say, under a root of its own.
 * Elements attach to their node's entity, so a node's transform moves everything it places.
 * Nodes are compared by index: an edited node updates its entity in place, and the entities of
 * removed nodes go (their children re-parent to the root until a later node claims them).
 */
class SceneGraph {
    readonly root: Entity;

    private app: AppBase;

    private entities: Entity[] = [];

    private nodes: readonly SceneNode[] = [];

    constructor(app: AppBase) {
        this.app = app;
        this.root = new Entity('scene', app);
        app.root.addChild(this.root);
    }

    /**
     * Brings the entities in line with the document's nodes.
     *
     * @param nodes - The document's nodes, already validated as trees.
     */
    setNodes(nodes: readonly SceneNode[]) {
        if (nodes === this.nodes) return;
        const { app, entities } = this;

        while (entities.length < nodes.length) {
            entities.push(new Entity(`node ${entities.length}`, app));
        }
        // removed nodes go, after their children are rescued below
        const removed = entities.splice(nodes.length);

        const parent = new Array<number>(nodes.length).fill(-1);
        nodes.forEach((node, i) => (node.children ?? []).forEach((child) => (parent[child] = i)));

        nodes.forEach((node, i) => {
            entities[i].name = node.name ?? `node ${i}`;
            this.place(i, node);
        });
        // parent after every entity exists, top-level nodes under the root
        nodes.forEach((_, i) => {
            const entity = entities[i];
            const target = parent[i] === -1 ? this.root : entities[parent[i]];
            if (entity.parent !== target) {
                entity.parent?.removeChild(entity);
                target.addChild(entity);
            }
        });
        // what elements attached to a removed node keep living, at the root, until they re-attach
        for (const entity of removed) {
            for (const child of entity.children.slice()) {
                entity.removeChild(child);
                this.root.addChild(child);
            }
            entity.destroy();
        }

        this.nodes = nodes;
        app.renderNextFrame = true;
    }

    // a node's entity at the node's own transform
    private place(index: number, node: SceneNode) {
        const entity = this.entities[index];
        const { position = [0, 0, 0], rotation = [0, 0, 0], scale = 1 } = node.transform ?? {};
        entity.setLocalPosition(position[0], position[1], position[2]);
        entity.setLocalEulerAngles(rotation[0], rotation[1], rotation[2]);
        entity.setLocalScale(scale, scale, scale);
    }

    /**
     * Sets a value an animation writes on a node, in place of its transform's: `position`,
     * `rotation` (a quaternion, x y z w) or `scale` (uniform). Unknown values and nodes are ignored.
     *
     * @param index - The node.
     * @param name - The value.
     * @param value - Its numbers.
     */
    setAnimated(index: number, name: string, value: number[]) {
        const entity = this.entities[index];
        if (!entity) return;
        if (name === 'position') entity.setLocalPosition(value[0], value[1], value[2]);
        else if (name === 'rotation') entity.setLocalRotation(quat.set(value[0], value[1], value[2], value[3]));
        else if (name === 'scale') entity.setLocalScale(value[0], value[0], value[0]);
        else return;
        this.app.renderNextFrame = true;
    }

    /**
     * A value of a node's transform as it is now, as {@link setAnimated} takes it; null for an
     * unknown value or node.
     *
     * @param index - The node.
     * @param name - `position`, `rotation` or `scale`.
     * @returns Its numbers.
     */
    animatedValue(index: number, name: string): number[] | null {
        const entity = this.entities[index];
        if (!entity) return null;
        if (name === 'position') {
            const p = entity.getLocalPosition();
            return [p.x, p.y, p.z];
        }
        if (name === 'rotation') {
            const q = entity.getLocalRotation();
            return [q.x, q.y, q.z, q.w];
        }
        return name === 'scale' ? [entity.getLocalScale().x] : null;
    }

    /** Puts every node back at its own transform, after animations moved them. */
    restore() {
        this.nodes.forEach((node, i) => this.place(i, node));
        this.app.renderNextFrame = true;
    }

    /** The entity of a node, or the root for a node that doesn't exist. */
    entity(index: number | undefined): Entity {
        return (index !== undefined && this.entities[index]) || this.root;
    }

    /**
     * Moves a point from a node's space into world space.
     *
     * @param index - The node.
     * @param point - The point in node space.
     * @param result - Receives the world point.
     * @returns The result.
     */
    toWorld(index: number | undefined, point: ArrayLike<number>, result = new Vec3()) {
        tmp.set(point[0], point[1], point[2]);
        return this.entity(index).getWorldTransform().transformPoint(tmp, result);
    }

    /** A node's uniform world scale, which carries node-space distances into world space. */
    worldScale(index: number | undefined) {
        return this.entity(index).getWorldTransform().getScale(tmp).x;
    }

    destroy() {
        this.root.destroy();
        this.entities = [];
    }
}

export { SceneGraph };
