import type { VolumeShape } from '../settings';

/**
 * Whether a point in a volume shape's node space is inside the shape: the one rule for its volume's
 * events, a volume holding the points inside any of its shapes (`docs/experience-settings-v3.md`
 * §2.3). Capsule, cylinder and
 * cone lie along +Y, `height` being the whole height; a capsule's is at least twice its radius,
 * and a cone's apex is at `+height / 2`. Points on the surface are inside.
 *
 * @param shape - The shape.
 * @param x - The point's x, in the node's space.
 * @param y - Its y.
 * @param z - Its z.
 * @returns Whether it is inside.
 */
const shapeContains = (shape: VolumeShape, x: number, y: number, z: number): boolean => {
    switch (shape.shape) {
        case 'box': {
            const [hx, hy, hz] = shape.halfExtents;
            return Math.abs(x) <= hx && Math.abs(y) <= hy && Math.abs(z) <= hz;
        }
        case 'sphere':
            return x * x + y * y + z * z <= shape.radius * shape.radius;
        case 'cylinder':
            return Math.abs(y) <= shape.height / 2 && x * x + z * z <= shape.radius * shape.radius;
        case 'capsule': {
            const { radius } = shape;
            // the segment between the caps' centres
            const half = Math.max(shape.height / 2 - radius, 0);
            const dy = Math.abs(y) - Math.min(Math.abs(y), half);
            return x * x + dy * dy + z * z <= radius * radius;
        }
        case 'cone': {
            const { height } = shape;
            if (Math.abs(y) > height / 2) return false;
            // the radius narrows from the base at -height / 2 to nothing at the apex
            const r = height > 0 ? (shape.radius * (height / 2 - y)) / height : 0;
            return x * x + z * z <= r * r;
        }
        default:
            // an unknown shape contains nothing
            return false;
    }
};

/**
 * The signed distance from a point in a volume shape's node space to the shape's surface: negative
 * inside, 0 on it, positive outside, so `shapeDistance(…) <= 0` is `shapeContains`. A volume's is
 * the least of its shapes'; effects fade by it inside them (`falloff`), and the shaders compute the
 * same (`effects/shaders.ts`).
 *
 * @param shape - The shape.
 * @param x - The point's x, in the node's space.
 * @param y - Its y.
 * @param z - Its z.
 * @returns The distance, in the node's units; Infinity for an unknown shape.
 */
const shapeDistance = (shape: VolumeShape, x: number, y: number, z: number): number => {
    switch (shape.shape) {
        case 'box': {
            const [hx, hy, hz] = shape.halfExtents;
            const qx = Math.abs(x) - hx;
            const qy = Math.abs(y) - hy;
            const qz = Math.abs(z) - hz;
            return Math.hypot(Math.max(qx, 0), Math.max(qy, 0), Math.max(qz, 0)) + Math.min(Math.max(qx, qy, qz), 0);
        }
        case 'sphere':
            return Math.hypot(x, y, z) - shape.radius;
        case 'cylinder': {
            const dr = Math.hypot(x, z) - shape.radius;
            const dy = Math.abs(y) - shape.height / 2;
            return Math.min(Math.max(dr, dy), 0) + Math.hypot(Math.max(dr, 0), Math.max(dy, 0));
        }
        case 'capsule': {
            const { radius } = shape;
            const half = Math.max(shape.height / 2 - radius, 0);
            return Math.hypot(x, Math.max(Math.abs(y) - half, 0), z) - radius;
        }
        case 'cone': {
            // a capped cone from radius `radius` at -h to 0 at +h (Inigo Quilez's exact distance)
            const h = shape.height / 2;
            const r1 = shape.radius;
            const qx = Math.hypot(x, z);
            const qy = y;
            const cax = qx - Math.min(qx, qy < 0 ? r1 : 0);
            const cay = Math.abs(qy) - h;
            // k1 = (0, h), k2 = (-r1, 2h)
            const k2x = -r1;
            const k2y = 2 * h;
            const t = Math.min(Math.max(((0 - qx) * k2x + (h - qy) * k2y) / (k2x * k2x + k2y * k2y), 0), 1);
            const cbx = qx + k2x * t;
            const cby = qy - h + k2y * t;
            const s = cbx < 0 && cay < 0 ? -1 : 1;
            return s * Math.sqrt(Math.min(cax * cax + cay * cay, cbx * cbx + cby * cby));
        }
        default:
            return Infinity;
    }
};

export { shapeContains, shapeDistance };
