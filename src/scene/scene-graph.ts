import { Entity, Mat4, Quat, Vec3 } from 'playcanvas';
import type { AppBase } from 'playcanvas';

import { aimOrder } from '../schemas/v3';
import type { SceneNode } from '../settings';

import { lookRotation } from './look-rotation';

const tmp = new Vec3();
const tmp2 = new Vec3();
const quat = new Quat();
const rolled = new Quat();
const inverse = new Mat4();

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

        this.nodes = nodes;
        this.aims = aimOrder(nodes);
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
        // turned once parented, as the nodes they look at may be anywhere
        this.aimAll();
        // what elements attached to a removed node keep living, at the root, until they re-attach
        for (const entity of removed) {
            for (const child of entity.children.slice()) {
                entity.removeChild(child);
                this.root.addChild(child);
            }
            entity.destroy();
        }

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
     * `rotation` (Euler degrees, as its transform's), `roll` (degrees, on a node looking at
     * another, in place of its `lookAt.roll`) or `scale` (uniform). The nodes looking at others
     * turn again, as any write may move what they look at. Unknown values and nodes are ignored.
     *
     * @param index - The node.
     * @param name - The value.
     * @param value - Its numbers.
     */
    setAnimated(index: number, name: string, value: number[]) {
        const entity = this.entities[index];
        if (!entity) return;
        if (name === 'position') {
            entity.setLocalPosition(value[0], value[1], value[2]);
        } else if (name === 'rotation') {
            this.turns.set(index, value.slice(0, 3));
            entity.setLocalEulerAngles(value[0], value[1], value[2]);
        } else if (name === 'roll') {
            this.rolls.set(index, value[0]);
        } else if (name === 'scale') {
            entity.setLocalScale(value[0], value[0], value[0]);
        } else {
            return;
        }
        this.aimAll();
        this.app.renderNextFrame = true;
    }

    // the nodes looking at others, in the order they turn
    private aims: number[] = [];

    // the rolls animations give nodes looking at others
    private rolls = new Map<number, number>();

    // the Euler angles animated nodes are turned to, as written: the entity's own come back
    // wrapped, which would turn a `set` the wrong way
    private turns = new Map<number, number[]>();

    /**
     * The roll of a node looking at another, as animated or as it rests; 0 for any other node.
     *
     * @param index - The node.
     * @returns Degrees.
     */
    roll(index: number) {
        return this.rolls.get(index) ?? this.nodes[index]?.lookAt?.roll ?? 0;
    }

    // turns the nodes looking at others, each after what moves it or what it looks at
    private aimAll() {
        for (const index of this.aims) this.aim(index);
    }

    // turns a node to the node it looks at, in its parent's space (a sibling's own position there,
    // its parent's the origin, both exact), then by its roll
    private aim(index: number) {
        const entity = this.entities[index];
        const looked = this.nodes[index]?.lookAt?.node;
        const target = looked === undefined ? undefined : this.entities[looked];
        if (!entity || !target) return;
        const p = entity.getLocalPosition();
        const t =
            target === entity.parent
                ? tmp2.set(0, 0, 0)
                : target.parent === entity.parent
                ? target.getLocalPosition()
                : inverse
                      .copy(entity.parent!.getWorldTransform())
                      .invert()
                      .transformPoint(this.worldPosition(looked!, tmp2), tmp2);
        const [x, y, z, w] = lookRotation([t.x - p.x, t.y - p.y, t.z - p.z]);
        quat.set(x, y, z, w);
        const roll = this.roll(index);
        if (roll !== 0) quat.mul(rolled.setFromEulerAngles(0, 0, roll));
        entity.setLocalRotation(quat);
    }

    /**
     * A node's position in world space, from its local position through its parent's transform:
     * the world transform's own translation is single precision, which turns a camera looking at a
     * point a hair ahead of it.
     *
     * @param index - The node.
     * @param result - Receives the world point.
     * @returns The result.
     */
    worldPosition(index: number, result = new Vec3()): Vec3 {
        // through each parent's own position, rotation and scale, in double precision: a tour's
        // camera is the child of the node it looks at, which may be far from the origin
        const entity = this.entity(index);
        result.copy(entity.getLocalPosition());
        for (let parent = entity.parent; parent; parent = parent.parent) {
            result.mul(parent.getLocalScale());
            parent.getLocalRotation().transformVector(result, result);
            result.add(parent.getLocalPosition());
        }
        return result;
    }

    /**
     * Carries a point from the space one node is placed in (its parent's) into another's, as the
     * nodes are now. The same point for two nodes with one parent.
     *
     * @param point - The point, in the space `from` is placed in.
     * @param from - The node.
     * @param to - The other node.
     * @returns The point, in the space `to` is placed in.
     */
    carry(point: number[], from: number, to: number): number[] {
        const a = this.entity(from).parent ?? this.root;
        const b = this.entity(to).parent ?? this.root;
        if (a === b) return point;
        a.getWorldTransform().transformPoint(tmp2.set(point[0], point[1], point[2]), tmp2);
        inverse.copy(b.getWorldTransform()).invert().transformPoint(tmp2, tmp2);
        return [tmp2.x, tmp2.y, tmp2.z];
    }

    /**
     * A value of a node's transform as it is now, as {@link setAnimated} takes it; null for an
     * unknown value or node.
     *
     * @param index - The node.
     * @param name - `position`, `rotation`, `roll` or `scale`.
     * @returns Its numbers.
     */
    animatedValue(index: number, name: string): number[] | null {
        const entity = this.entities[index];
        if (!entity) return null;
        if (name === 'roll') return [this.roll(index)];
        if (name === 'position') {
            const p = entity.getLocalPosition();
            return [p.x, p.y, p.z];
        }
        if (name === 'rotation') {
            return (this.turns.get(index) ?? this.nodes[index]?.transform?.rotation ?? [0, 0, 0]).slice();
        }
        return name === 'scale' ? [entity.getLocalScale().x] : null;
    }

    /** Puts every node back at its own transform, after animations moved them. */
    restore() {
        this.rolls.clear();
        this.turns.clear();
        this.nodes.forEach((node, i) => this.place(i, node));
        this.aimAll();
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
