import { CubicSpline } from '../core/spline';
import type { Track } from '../settings';

type LoopMode = 'none' | 'repeat' | 'pingpong';

/**
 * Maps a time onto a loop of `duration` seconds: `none` holds at the end, `repeat` wraps and
 * `pingpong` runs forward then backward. The animation's clock and each track use it, in turn.
 *
 * @param time - Seconds, 0 or more.
 * @param duration - The loop's length in seconds.
 * @param loopMode - How the loop continues past its end.
 * @returns The time within the loop.
 */
const loopTime = (time: number, duration: number, loopMode: LoopMode) => {
    if (duration <= 0) return 0;
    switch (loopMode) {
        case 'repeat': {
            const t = time % duration;
            return t < 0 ? t + duration : t;
        }
        case 'pingpong': {
            const t = Math.abs(time) % (duration * 2);
            return t > duration ? duration * 2 - t : t;
        }
        default:
            return Math.max(0, Math.min(duration, time));
    }
};

// The keys between two cuts, with their values flattened one key after another
type Segment = {
    times: number[];
    points: number[];
    spline: CubicSpline | null;
};

// Flips quaternions (4 numbers at `offset` in each key of `dim`) so each is on the same side as the
// one before: q and -q are the same rotation, and interpolating between opposite signs goes the
// long way round
const alignQuaternions = (points: number[], dim: number, offset: number, from = 0) => {
    for (let k = from + dim; k < points.length; k += dim) {
        let dot = 0;
        for (let c = 0; c < 4; c++) dot += points[k - dim + offset + c] * points[k + offset + c];
        if (dot < 0) for (let c = 0; c < 4; c++) points[k + offset + c] = -points[k + offset + c];
    }
};

/**
 * A v3 track's whole curve: its keys, interpolation and loop mode. Evaluates every value the
 * track writes at a time on its animation's clock. Two keys at the same time are a cut: the curve
 * splits there, the first key ending one segment and the second starting the next. A node's
 * `rotation` is a quaternion: its keys are kept on one side, so it turns the short way, and it is
 * interpolated component-wise and normalised.
 */
class TrackCurve {
    /** The value names, in the order {@link evaluate} writes them. */
    readonly names: string[];

    /** How many numbers each value has per key, in the order of {@link names}. */
    readonly sizes: number[];

    readonly duration: number;

    readonly loopMode: LoopMode;

    private interpolation: Track['interpolation'];

    private segments: Segment[] = [];

    private dim: number;

    private scratch: number[] = [];

    // where a node's rotation quaternion sits in each key's numbers, or -1
    private rotation = -1;

    constructor(track: Track) {
        const { times, values } = track.keyframes;
        this.duration = track.duration;
        this.loopMode = track.loopMode;
        this.interpolation = track.interpolation;
        this.names = Object.keys(values);
        this.sizes = this.names.map((name) => values[name].length / times.length);
        this.dim = this.sizes.reduce((a, b) => a + b, 0);
        const r = 'node' in track.target ? this.names.indexOf('rotation') : -1;
        if (r >= 0 && this.sizes[r] === 4) this.rotation = this.sizes.slice(0, r).reduce((a, b) => a + b, 0);

        // each key's numbers, every value's in turn
        const keyPoints = (i: number) =>
            this.names.flatMap((name, n) => values[name].slice(i * this.sizes[n], (i + 1) * this.sizes[n]));

        let start = 0;
        for (let i = 1; i <= times.length; i++) {
            if (i === times.length || times[i] === times[i - 1]) {
                const segTimes = times.slice(start, i);
                const segPoints: number[] = [];
                for (let k = start; k < i; k++) segPoints.push(...keyPoints(k));
                if (this.rotation >= 0) alignQuaternions(segPoints, this.dim, this.rotation);
                this.segments.push({ times: segTimes, points: segPoints, spline: null });
                start = i;
            }
        }

        // a repeating track with no cut closes into a loop over its duration
        const looping = this.loopMode === 'repeat' && this.segments.length === 1;
        const smoothness = track.smoothness ?? 1;
        for (const segment of this.segments) {
            if (segment.times.length < 2) continue;
            if (this.interpolation === 'spline') {
                segment.spline = looping
                    ? CubicSpline.fromPointsLooping(this.duration, segment.times, segment.points, smoothness)
                    : CubicSpline.fromPoints(segment.times, segment.points, smoothness);
            } else if (this.interpolation === 'linear' && looping) {
                // the last key runs on to the first, a duration later
                segment.times = [...segment.times, segment.times[0] + this.duration];
                segment.points = [...segment.points, ...segment.points.slice(0, this.dim)];
                if (this.rotation >= 0) alignQuaternions(segment.points, this.dim, this.rotation, segment.points.length - 2 * this.dim);
            }
        }
    }

    /**
     * Evaluates the track at a time on its animation's clock.
     *
     * @param clockTime - Seconds on the animation's clock.
     * @param result - Receives each value's numbers, in the order of {@link names}.
     * @returns The result.
     */
    evaluate(clockTime: number, result: number[]) {
        const t = loopTime(clockTime, this.duration, this.loopMode);

        // the segment holding t: the last one starting at or before it
        let segment = this.segments[0];
        for (let i = 1; i < this.segments.length && this.segments[i].times[0] <= t; i++) {
            segment = this.segments[i];
        }

        const { times, points, spline } = segment;
        const { dim } = this;
        result.length = dim;
        const last = times.length - 1;
        const copyKey = (k: number) => {
            for (let d = 0; d < dim; d++) result[d] = points[k * dim + d];
        };

        if (spline) {
            // clamps at its ends itself, and a looping one runs on past the outer keys
            spline.evaluate(t, this.scratch);
            for (let d = 0; d < dim; d++) result[d] = this.scratch[d];
        } else if (t <= times[0] || last === 0) {
            copyKey(0);
        } else if (t >= times[last]) {
            copyKey(last);
        } else {
            let k = 0;
            while (t >= times[k + 1]) k++;
            if (this.interpolation === 'step') {
                copyKey(k);
            } else {
                const f = (t - times[k]) / (times[k + 1] - times[k]);
                for (let d = 0; d < dim; d++) {
                    const a = points[k * dim + d];
                    result[d] = a + (points[(k + 1) * dim + d] - a) * f;
                }
            }
        }
        if (this.rotation >= 0) {
            const o = this.rotation;
            const length = Math.hypot(result[o], result[o + 1], result[o + 2], result[o + 3]) || 1;
            for (let c = 0; c < 4; c++) result[o + c] /= length;
        }
        return result;
    }

    /**
     * For a value that switches (0.5 or more is on): the seconds since it last switched, at a time
     * on its animation's clock. A curve between keys is taken as straight.
     *
     * @param clockTime - Seconds on the animation's clock.
     * @param name - The value, one number per key.
     * @returns Seconds; Infinity when it hasn't switched by then.
     */
    sinceSwitch(clockTime: number, name: string) {
        const t = loopTime(clockTime, this.duration, this.loopMode);
        const n = this.names.indexOf(name);
        const offset = this.sizes.slice(0, n).reduce((a, b) => a + b, 0);
        const { dim } = this;
        let last = -Infinity;
        let on: boolean | null = null;
        for (const { times, points } of this.segments) {
            for (let k = 0; k < times.length && times[k] <= t; k++) {
                const v = points[k * dim + offset];
                if (on !== null && v >= 0.5 !== on) {
                    // a step or a cut switches at the key; a ramp where it crosses 0.5
                    const prev = points[(k - 1) * dim + offset];
                    last =
                        k === 0 || this.interpolation === 'step'
                            ? times[k]
                            : times[k - 1] + ((0.5 - prev) / (v - prev)) * (times[k] - times[k - 1]);
                }
                on = v >= 0.5;
                // the ramp to the next key crossing before t
                const next = k + 1 < times.length ? points[(k + 1) * dim + offset] : v;
                if (this.interpolation !== 'step' && k + 1 < times.length && times[k + 1] > t && next >= 0.5 !== on) {
                    const at = times[k] + ((0.5 - v) / (next - v)) * (times[k + 1] - times[k]);
                    if (at <= t) {
                        last = at;
                        on = !on;
                    }
                }
            }
        }
        return Number.isFinite(last) ? t - last : Infinity;
    }
}

export type { LoopMode };
export { TrackCurve, loopTime };
