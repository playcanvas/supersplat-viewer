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

export { volumeContains };
