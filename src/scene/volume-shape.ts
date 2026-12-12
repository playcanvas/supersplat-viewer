import type { Volume } from '../settings';

/**
 * Whether a point in a volume's node space is inside the volume's shape: the one rule for its
 * events and, later, its effects (`docs/experience-settings-v3.md` §2.3). Capsule, cylinder and
 * cone lie along +Y, `height` being the whole height; a capsule's is at least twice its radius,
 * and a cone's apex is at `+height / 2`. Points on the surface are inside.
 *
 * @param volume - The volume.
 * @param x - The point's x, in the node's space.
 * @param y - Its y.
 * @param z - Its z.
 * @returns Whether it is inside.
 */
const volumeContains = (volume: Volume, x: number, y: number, z: number): boolean => {
    switch (volume.shape) {
        case 'box': {
            const [hx, hy, hz] = volume.halfExtents;
            return Math.abs(x) <= hx && Math.abs(y) <= hy && Math.abs(z) <= hz;
        }
        case 'sphere':
            return x * x + y * y + z * z <= volume.radius * volume.radius;
        case 'cylinder':
            return Math.abs(y) <= volume.height / 2 && x * x + z * z <= volume.radius * volume.radius;
        case 'capsule': {
            const { radius } = volume;
            // the segment between the caps' centres
            const half = Math.max(volume.height / 2 - radius, 0);
            const dy = Math.abs(y) - Math.min(Math.abs(y), half);
            return x * x + dy * dy + z * z <= radius * radius;
        }
        case 'cone': {
            const { height } = volume;
            if (Math.abs(y) > height / 2) return false;
            // the radius narrows from the base at -height / 2 to nothing at the apex
            const r = height > 0 ? (volume.radius * (height / 2 - y)) / height : 0;
            return x * x + z * z <= r * r;
        }
        default:
            // an unknown shape contains nothing
            return false;
    }
};

/**
 * The signed distance from a point in a volume's node space to the volume's surface: negative
 * inside, 0 on it, positive outside, so `volumeDistance(…) <= 0` is `volumeContains`. Effects fade
 * by it beyond the shape (`falloff`), and the shaders compute the same (`effects/shaders.ts`).
 *
 * @param volume - The volume.
 * @param x - The point's x, in the node's space.
 * @param y - Its y.
 * @param z - Its z.
 * @returns The distance, in the node's units; Infinity for an unknown shape.
 */
const volumeDistance = (volume: Volume, x: number, y: number, z: number): number => {
    switch (volume.shape) {
        case 'box': {
            const [hx, hy, hz] = volume.halfExtents;
            const qx = Math.abs(x) - hx;
            const qy = Math.abs(y) - hy;
            const qz = Math.abs(z) - hz;
            return Math.hypot(Math.max(qx, 0), Math.max(qy, 0), Math.max(qz, 0)) + Math.min(Math.max(qx, qy, qz), 0);
        }
        case 'sphere':
            return Math.hypot(x, y, z) - volume.radius;
        case 'cylinder': {
            const dr = Math.hypot(x, z) - volume.radius;
            const dy = Math.abs(y) - volume.height / 2;
            return Math.min(Math.max(dr, dy), 0) + Math.hypot(Math.max(dr, 0), Math.max(dy, 0));
        }
        case 'capsule': {
            const { radius } = volume;
            const half = Math.max(volume.height / 2 - radius, 0);
            return Math.hypot(x, Math.max(Math.abs(y) - half, 0), z) - radius;
        }
        case 'cone': {
            // a capped cone from radius `radius` at -h to 0 at +h (Inigo Quilez's exact distance)
            const h = volume.height / 2;
            const r1 = volume.radius;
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

/**
 * How far beyond a volume's shape its effects fade to nothing: its `falloff`, a fraction of its
 * size, the largest of its half extents, radius and half height.
 *
 * @param volume - The volume.
 * @returns The distance, in the node's units.
 */
const volumeFalloff = (volume: Volume): number => {
    const falloff = volume.falloff ?? 0;
    switch (volume.shape) {
        case 'box':
            return falloff * Math.max(...volume.halfExtents);
        case 'sphere':
            return falloff * volume.radius;
        case 'capsule':
        case 'cylinder':
        case 'cone':
            return falloff * Math.max(volume.radius, volume.height / 2);
        default:
            return 0;
    }
};

export { volumeContains, volumeDistance, volumeFalloff };
