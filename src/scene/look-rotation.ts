// Turning a node to look at a point, without the engine, so migration (which runs anywhere) and the
// scene graph agree. A node looks down its -Z with its +Y up, as a camera does.

type Vec3Like = readonly [number, number, number] | readonly number[];

/**
 * The rotation that turns -Z toward `direction`, keeping +Y as near `up` as it can, as the engine's
 * `Mat4.setLookAt` builds it. Looking straight along `up` keeps +X on the world's +X.
 *
 * @param direction - Where to look; needn't be unit length.
 * @param up - The up direction. Default +Y.
 * @returns A unit quaternion, x y z w.
 */
const lookRotation = (direction: Vec3Like, up: Vec3Like = [0, 1, 0]): [number, number, number, number] => {
    // z points back, away from what is looked at
    let zx = -direction[0];
    let zy = -direction[1];
    let zz = -direction[2];
    const zl = Math.hypot(zx, zy, zz) || 1;
    zx /= zl;
    zy /= zl;
    zz /= zl;
    // x = up × z
    let xx = up[1] * zz - up[2] * zy;
    let xy = up[2] * zx - up[0] * zz;
    let xz = up[0] * zy - up[1] * zx;
    let xl = Math.hypot(xx, xy, xz);
    if (xl < 1e-9) {
        // looking along up: keep +X, made perpendicular to z
        const d = zx;
        xx = 1 - d * zx;
        xy = -d * zy;
        xz = -d * zz;
        xl = Math.hypot(xx, xy, xz) || 1;
    }
    xx /= xl;
    xy /= xl;
    xz /= xl;
    // y = z × x
    const yx = zy * xz - zz * xy;
    const yy = zz * xx - zx * xz;
    const yz = zx * xy - zy * xx;

    // the quaternion of the matrix whose columns are x, y, z
    const trace = xx + yy + zz;
    let qx;
    let qy;
    let qz;
    let qw;
    if (trace > 0) {
        const s = Math.sqrt(trace + 1) * 2;
        qw = s / 4;
        qx = (yz - zy) / s;
        qy = (zx - xz) / s;
        qz = (xy - yx) / s;
    } else if (xx > yy && xx > zz) {
        const s = Math.sqrt(1 + xx - yy - zz) * 2;
        qw = (yz - zy) / s;
        qx = s / 4;
        qy = (yx + xy) / s;
        qz = (zx + xz) / s;
    } else if (yy > zz) {
        const s = Math.sqrt(1 + yy - xx - zz) * 2;
        qw = (zx - xz) / s;
        qx = (yx + xy) / s;
        qy = s / 4;
        qz = (zy + yz) / s;
    } else {
        const s = Math.sqrt(1 + zz - xx - yy) * 2;
        qw = (xy - yx) / s;
        qx = (zx + xz) / s;
        qy = (zy + yz) / s;
        qz = s / 4;
    }
    const ql = Math.hypot(qx, qy, qz, qw) || 1;
    return [qx / ql, qy / ql, qz / ql, qw / ql];
};

// How near ±90° about Y the angles about X and Z become undefined, and one stands for both
const GIMBAL = 1 - 1e-12;

/**
 * A quaternion as Euler angles in degrees, in the engine's order (`Quat.getEulerAngles`), as a
 * node's transform keeps its rotation. Exact to the gimbal itself: the engine folds anything
 * within 0.26° of ±90° about Y into it, which a camera looking along X would lose.
 *
 * @param q - A unit quaternion, x y z w.
 * @returns The angles about X, Y and Z.
 */
const eulerAngles = (q: readonly number[]): [number, number, number] => {
    const [qx, qy, qz, qw] = q;
    const toDeg = 180 / Math.PI;
    const a2 = 2 * (qw * qy - qx * qz);
    if (a2 <= -GIMBAL) return [2 * Math.atan2(qx, qw) * toDeg, -90, 0];
    if (a2 >= GIMBAL) return [2 * Math.atan2(qx, qw) * toDeg, 90, 0];
    return [
        Math.atan2(2 * (qw * qx + qy * qz), 1 - 2 * (qx * qx + qy * qy)) * toDeg,
        Math.asin(a2) * toDeg,
        Math.atan2(2 * (qw * qz + qx * qy), 1 - 2 * (qy * qy + qz * qz)) * toDeg
    ];
};

export { eulerAngles, lookRotation };
