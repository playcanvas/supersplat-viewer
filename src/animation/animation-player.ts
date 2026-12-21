import type { TrackTarget } from '../settings';

import type { PlayedAnimation as Animation } from './generate-tracks';
import { loopTime, TrackCurve } from './track-curve';

// Node values that move what the node places: an animation writing them on a camera's node drives
// the view while it plays, as one moving the node a camera's node looks at does
const PLACE_VALUES = ['position', 'rotation', 'roll'];

/** Receives the values a track writes, for the targets the viewer applies itself. */
type ValueWriter = (target: TrackTarget, name: string, value: number[]) => void;

/** Gives a value as the scene shows it now, for a `set` to move from; null for one it can't read. */
type ValueReader = (target: TrackTarget, name: string) => number[] | null;

// A track ready to evaluate, with the key each of its values is owned under
type TrackRuntime = {
    target: TrackTarget;
    curve: TrackCurve;
    keys: string[];
    result: number[];
};

// One animation's playback: its clock and whether it runs
type AnimationRuntime = {
    animation: Animation;
    tracks: TrackRuntime[];
    // the cameras it moves: their nodes, or the nodes locked ones look at
    cameras: number[];
    // when it last started playing, by the player's count, 0 never: the newest moving a camera
    // drives that camera's view
    started: number;
    // started and not stopped; a paused animation is still playing
    playing: boolean;
    paused: boolean;
    // seconds since it started, which the clock maps into its duration
    elapsed: number;
    // started from 0 and not yet advanced, so a marker at 0 fires on the first update
    fresh: boolean;
};

// A `set` moving a value from where it was, while it still owns the value
type Tween = {
    owner: number;
    target: TrackTarget;
    name: string;
    key: string;
    from: number[];
    to: number[];
    elapsed: number;
    duration: number;
};

const targetKey = (target: TrackTarget) => JSON.stringify(target);

// The key a value is owned under
const valueKey = (target: TrackTarget, name: string) => `${targetKey(target)} ${name}`;

// The elapsed times in (from, to] (or [from, to] when `inclusive`) at which a clock is at `base`
// on a cycle of `period` seconds (Infinity for a clock that doesn't repeat)
const passes = (base: number, period: number, from: number, to: number, inclusive: boolean, out: number[]) => {
    let e = Number.isFinite(period) ? base + Math.ceil((from - base) / period) * period : base;
    if (e < from || (e === from && !inclusive)) e += period;
    for (; e <= to; e += period) out.push(e);
};

// The numbers a track writes for a value: a splat's `visible` also gives the seconds since it last
// switched, so its transition shows the moment the clock is at, on seek as in play
const written = (track: TrackRuntime, name: string, value: number[], clock: number) =>
    'splat' in track.target && name === 'visible' ? [value[0], track.curve.sinceSwitch(clock, name)] : value;

// Moves `from` toward `to` by a fraction, each number on its own: a rotation's Euler angles turn as
// far as they say
const blend = (from: number[], to: number[], f: number) => from.map((v, i) => v + (to[i] - v) * f);

/**
 * Plays a document's animations, as `docs/experience-settings-v3.md` §2.5 describes. Each
 * animation's clock maps elapsed time into its duration; each track maps the clock onto its own
 * curve. Each value has one writer at a time, the last animation to start writing it: a newer one
 * silences the older on that value only, until the older restarts. An animation moving cameras
 * drives each one's view while it plays, the last started that moves a camera driving its view
 * ({@link viewOf}). A `set` action is
 * a writer too ({@link set}): the newest writer of the values it names, moving them there.
 * Markers fire as playback passes them, never on seek.
 *
 * Holds no engine state: values go to the writer, the view's camera moving with its node; which
 * camera that is, is the viewer's: {@link viewOf} gives the animation driving a camera.
 */
class AnimationPlayer {
    /** Called with every value a playing animation owns, each update and on seek. */
    write: ValueWriter;

    /** Reads a value as the scene shows it, for a `set` to move from. */
    read: ValueReader;

    /** Called when an animation stops on its own: a `none` clock reaching its end. */
    onEnd: ((index: number) => void) | null = null;

    /** Called when playback passes one of an animation's markers, by its index in `markers`. */
    onMarker: ((index: number, marker: number) => void) | null = null;

    private runtimes: AnimationRuntime[] = [];

    // value key to the animation that owns it, or to a `set` (negative)
    private owners = new Map<string, number>();

    // the `set`s moving values
    private tweens: Tween[] = [];

    // the owner the next `set` writes under
    private nextSet = -1;

    // how many times an animation has started playing
    private starts = 0;

    constructor(write: ValueWriter, read: ValueReader = () => null) {
        this.write = write;
        this.read = read;
    }

    /**
     * Takes a new list of animations. When `reset` is false the list is a property edit:
     * entries keep their playback (their clocks run on with the rewritten tracks). When it is
     * true (the list's length changed, or a host says entries moved) every animation stops.
     *
     * @param animations - The document's animations.
     * @param reset - Whether entries' runtime state resets.
     * @param cameraNodes - Each camera's node, by camera index, for which animations move a camera.
     * @param lookedAt - The node each camera's node looks at, by camera index (undefined for none):
     * moving it moves the camera.
     */
    setAnimations(
        animations: readonly Animation[],
        reset: boolean,
        cameraNodes: readonly number[] = [],
        lookedAt: readonly (number | undefined)[] = []
    ) {
        const previous = this.runtimes;
        if (reset) {
            this.owners.clear();
            this.tweens = [];
        }
        this.runtimes = animations.map((animation, i) => {
            const cameras = new Set<number>();
            const tracks = animation.tracks.map((track) => {
                const curve = new TrackCurve(track);
                const { target } = track;
                const camera = 'node' in target ? cameraNodes.indexOf(target.node) : -1;
                if (camera !== -1 && curve.names.some((n) => PLACE_VALUES.includes(n))) cameras.add(camera);
                if ('node' in target && curve.names.includes('position')) {
                    lookedAt.forEach((node, c) => node === target.node && cameras.add(c));
                }
                return {
                    target,
                    curve,
                    keys: curve.names.map((name) => valueKey(target, name)),
                    result: [] as number[]
                };
            });
            const old = reset ? undefined : previous[i];
            return {
                animation,
                tracks,
                cameras: [...cameras].sort((a, b) => a - b),
                started: old?.started ?? 0,
                playing: old?.playing ?? false,
                paused: old?.paused ?? false,
                elapsed: old?.elapsed ?? 0,
                fresh: old?.fresh ?? false
            };
        });
        // a property edit applies at once, at the current times
        this.runtimes.forEach((r, i) => {
            if (r.playing) this.apply(i);
        });
    }

    /** How many animations there are. */
    get count() {
        return this.runtimes.length;
    }

    /**
     * The animation driving a camera's view: the newest started that moves it, playing or paused,
     * or null.
     *
     * @param camera - The camera, or null.
     * @returns The animation's index, or null.
     */
    viewOf(camera: number | null): number | null {
        if (camera === null) return null;
        let found: number | null = null;
        let newest = 0;
        this.runtimes.forEach((r, i) => {
            if (r.playing && r.cameras.includes(camera) && r.started > newest) {
                found = i;
                newest = r.started;
            }
        });
        return found;
    }

    animation(index: number): Animation | undefined {
        return this.runtimes[index]?.animation;
    }

    isPlaying(index: number) {
        return !!this.runtimes[index]?.playing;
    }

    isPaused(index: number) {
        const r = this.runtimes[index];
        return !r || !r.playing || r.paused;
    }

    /** Whether a `none` clock has reached its end. */
    finished(index: number) {
        const r = this.runtimes[index];
        return !!r && r.animation.loopMode === 'none' && r.elapsed >= r.animation.duration;
    }

    /** The cameras an animation moves, by index, none for one moving no camera. */
    cameras(index: number): readonly number[] {
        return this.runtimes[index]?.cameras ?? [];
    }

    /** Whether an animation moves a camera, and so drives that camera's view while it plays. */
    drivesView(index: number) {
        return this.cameras(index).length > 0;
    }

    /** The animation's time on its clock, in seconds. */
    time(index: number) {
        const r = this.runtimes[index];
        return r ? loopTime(r.elapsed, r.animation.duration, r.animation.loopMode) : 0;
    }

    /**
     * Plays an animation. A paused one resumes from where it is and takes the view back; a stopped
     * one, or one a `none` clock has finished, restarts from 0 and takes every value it writes.
     *
     * @param index - The animation.
     */
    play(index: number) {
        const r = this.runtimes[index];
        if (!r) return;
        const { duration, loopMode } = r.animation;
        const finished = loopMode === 'none' && r.elapsed >= duration;
        if (!r.playing || finished) {
            r.elapsed = 0;
            r.fresh = true;
            // the newest writer takes every value it writes
            r.tracks.forEach((track) => track.keys.forEach((key) => this.owners.set(key, index)));
        }
        r.playing = true;
        r.paused = false;
        r.started = ++this.starts;
        this.apply(index);
    }

    /** Pauses an animation where it is. Its values stay. */
    pause(index: number) {
        const r = this.runtimes[index];
        if (r?.playing) r.paused = true;
    }

    /** Stops an animation. Its values stay where they are; playing it again restarts it. */
    stop(index: number) {
        const r = this.runtimes[index];
        if (!r) return;
        r.playing = false;
        r.paused = false;
    }

    /**
     * Moves an animation's clock and applies the values it still owns. Values another writer has
     * taken stay with it.
     *
     * @param index - The animation.
     * @param time - Seconds on its clock.
     */
    seek(index: number, time: number) {
        const r = this.runtimes[index];
        if (!r) return;
        const { duration, loopMode } = r.animation;
        r.elapsed = loopMode === 'repeat' ? loopTime(time, duration, 'repeat') : Math.max(0, Math.min(duration, time));
        r.fresh = false;
        this.apply(index);
    }

    /**
     * Sets values on a target, as a `set` action does: it becomes the newest writer of each, so an
     * animation writing one stops until it restarts, and moves each from where the scene shows it
     * over `duration` seconds (at once when 0, or when the value can't be read).
     *
     * @param target - The target, as a track's.
     * @param values - Value name to its numbers.
     * @param duration - Seconds to move there.
     */
    set(target: TrackTarget, values: Record<string, number[]>, duration = 0) {
        const owner = this.nextSet--;
        Object.entries(values).forEach(([name, to]) => {
            const key = valueKey(target, name);
            this.owners.set(key, owner);
            const from = duration > 0 ? this.read(target, name) : null;
            if (from && from.length === to.length) {
                this.tweens.push({ owner, target, name, key, from, to, elapsed: 0, duration });
            } else {
                this.write(target, name, to.slice());
            }
        });
    }

    /**
     * Advances every playing, unpaused animation and every `set` still moving a value. Markers
     * passed and animations ended are reported once all have advanced.
     *
     * @param dt - Seconds since the last update.
     * @returns Whether anything advanced, so a frame is needed.
     */
    update(dt: number) {
        let advanced = false;
        const reports: (() => void)[] = [];
        this.runtimes.forEach((r, i) => {
            if (!r.playing || r.paused) return;
            const { duration, loopMode, markers } = r.animation;
            const from = r.elapsed;
            r.elapsed += dt;
            advanced = true;
            this.apply(i);
            if (markers?.length && duration > 0) {
                const to = loopMode === 'none' ? Math.min(r.elapsed, duration) : r.elapsed;
                const period = loopMode === 'repeat' ? duration : loopMode === 'pingpong' ? duration * 2 : Infinity;
                const passed: [number, number][] = [];
                markers.forEach((marker, j) => {
                    const t = Math.max(0, Math.min(duration, marker.time));
                    // a pingpong clock is at t going out and coming back, once at either end
                    const bases = loopMode === 'pingpong' && t > 0 && t < duration ? [t, 2 * duration - t] : [t];
                    const times: number[] = [];
                    bases.forEach((base) => passes(base, period, from, to, r.fresh, times));
                    times.forEach((e) => passed.push([e, j]));
                });
                passed.sort((a, b) => a[0] - b[0]);
                passed.forEach(([, j]) => reports.push(() => this.onMarker?.(i, j)));
            }
            r.fresh = false;
            if (loopMode === 'none' && r.elapsed >= duration) {
                r.elapsed = duration;
                r.paused = true;
                reports.push(() => this.onEnd?.(i));
            } else if (loopMode !== 'none') {
                // keep the number small; the clock is periodic
                r.elapsed %= loopMode === 'repeat' ? duration : duration * 2;
            }
        });
        // a set moves its values while it still owns them
        this.tweens = this.tweens.filter((tween) => {
            if (this.owners.get(tween.key) !== tween.owner) return false;
            tween.elapsed += dt;
            const f = Math.min(1, tween.elapsed / tween.duration);
            this.write(tween.target, tween.name, blend(tween.from, tween.to, f));
            advanced = true;
            return f < 1;
        });
        reports.forEach((report) => report());
        return advanced;
    }

    /**
     * Writes every value an animation writes at a time on its clock, whoever owns it, without
     * touching its playback: an authoring tool's preview. The tool places the view itself.
     *
     * @param index - The animation.
     * @param time - Seconds on its clock, held within its duration.
     */
    sample(index: number, time: number) {
        const r = this.runtimes[index];
        if (!r) return;
        const clock = Math.max(0, Math.min(r.animation.duration, time));
        for (const track of r.tracks) {
            const { curve, result } = track;
            curve.evaluate(clock, result);
            let offset = 0;
            curve.names.forEach((name, n) => {
                const size = curve.sizes[n];
                this.write(track.target, name, written(track, name, result.slice(offset, offset + size), clock));
                offset += size;
            });
        }
    }

    // Writes the values the animation owns at its current time
    private apply(index: number) {
        const r = this.runtimes[index];
        const clock = this.time(index);
        for (const track of r.tracks) {
            const { curve, result } = track;
            let evaluated = false;
            let offset = 0;
            curve.names.forEach((name, n) => {
                const size = curve.sizes[n];
                if (this.owners.get(track.keys[n]) === index) {
                    if (!evaluated) {
                        curve.evaluate(clock, result);
                        evaluated = true;
                    }
                    this.write(track.target, name, written(track, name, result.slice(offset, offset + size), clock));
                }
                offset += size;
            });
        }
    }
}

export type { ValueReader, ValueWriter };
export { AnimationPlayer };
