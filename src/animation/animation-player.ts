import type { Animation, TrackTarget } from '../settings';

import { loopTime, TrackCurve } from './track-curve';

// Values that place a camera: an animation writing them drives the view while it plays
const POSE_VALUES = ['position', 'lookAt', 'fov'];

/** Receives the values a track writes, for the targets the viewer applies itself. */
type ValueWriter = (target: TrackTarget, name: string, value: number[]) => void;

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
    // the camera whose pose it animates, or null
    poseCamera: number | null;
    // started and not stopped; a paused animation is still playing
    playing: boolean;
    paused: boolean;
    // seconds since it started, which the clock maps into its duration
    elapsed: number;
};

/** A camera pose an animation writes, in the camera's node space. */
type AnimatedPose = {
    camera: number;
    position: number[];
    lookAt: number[];
    fov: number;
};

const targetKey = (target: TrackTarget) => JSON.stringify(target);

/**
 * Plays a document's animations, as `docs/experience-settings-v3.md` §2.5 describes. Each
 * animation's clock maps elapsed time into its duration; each track maps the clock onto its own
 * curve. Each value has one writer at a time, the last animation to start writing it: a newer one
 * silences the older on that value only, until the older restarts. An animation with camera pose
 * tracks drives the view while it plays, and only the last one started does.
 *
 * Holds no engine state: values go to the writer, and the view's pose is read from
 * {@link viewPose}.
 */
class AnimationPlayer {
    /** Called with every value a playing animation owns, each update and on seek. */
    write: ValueWriter;

    /** Called when an animation stops on its own: a `none` clock reaching its end. */
    onEnd: ((index: number) => void) | null = null;

    private runtimes: AnimationRuntime[] = [];

    // value key to the animation that owns it
    private owners = new Map<string, number>();

    private _view: number | null = null;

    private pose: AnimatedPose = { camera: 0, position: [0, 0, 0], lookAt: [0, 0, -1], fov: 60 };

    constructor(write: ValueWriter) {
        this.write = write;
    }

    /**
     * Takes a new list of animations. When `reset` is false the list is a property edit:
     * entries keep their playback (their clocks run on with the rewritten tracks). When it is
     * true (the list's length changed, or a host says entries moved) every animation stops.
     *
     * @param animations - The document's animations.
     * @param reset - Whether entries' runtime state resets.
     */
    setAnimations(animations: readonly Animation[], reset: boolean) {
        const previous = this.runtimes;
        if (reset) {
            this.owners.clear();
            this._view = null;
        }
        this.runtimes = animations.map((animation, i) => {
            let poseCamera: number | null = null;
            const tracks = animation.tracks.map((track) => {
                const curve = new TrackCurve(track);
                const key = targetKey(track.target);
                if ('camera' in track.target && curve.names.some((n) => POSE_VALUES.includes(n))) {
                    poseCamera = track.target.camera;
                }
                return {
                    target: track.target,
                    curve,
                    keys: curve.names.map((name) => `${key} ${name}`),
                    result: [] as number[]
                };
            });
            const old = reset ? undefined : previous[i];
            return {
                animation,
                tracks,
                poseCamera,
                playing: old?.playing ?? false,
                paused: old?.paused ?? false,
                elapsed: old?.elapsed ?? 0
            };
        });
        if (this._view !== null && this.runtimes[this._view]?.poseCamera === null) {
            this._view = null;
        }
        // a property edit applies at once, at the current times
        this.runtimes.forEach((r, i) => {
            if (r.playing) this.apply(i);
        });
    }

    /** How many animations there are. */
    get count() {
        return this.runtimes.length;
    }

    /** The animation driving the view, or null. */
    get view() {
        return this._view;
    }

    /** The view animation's camera pose at its current time, or null when none drives the view. */
    get viewPose(): Readonly<AnimatedPose> | null {
        return this._view === null ? null : this.pose;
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

    /** Whether an animation writes a camera's pose, and so drives the view while it plays. */
    drivesView(index: number) {
        const r = this.runtimes[index];
        return !!r && r.poseCamera !== null;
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
            // the newest writer takes every value it writes
            r.tracks.forEach((track) => track.keys.forEach((key) => this.owners.set(key, index)));
        }
        r.playing = true;
        r.paused = false;
        if (r.poseCamera !== null) this._view = index;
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
        if (this._view === index) this._view = null;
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
        this.apply(index);
    }

    /**
     * Advances every playing, unpaused animation.
     *
     * @param dt - Seconds since the last update.
     * @returns Whether anything advanced, so a frame is needed.
     */
    update(dt: number) {
        let advanced = false;
        this.runtimes.forEach((r, i) => {
            if (!r.playing || r.paused) return;
            const { duration, loopMode } = r.animation;
            r.elapsed += dt;
            advanced = true;
            this.apply(i);
            if (loopMode === 'none' && r.elapsed >= duration) {
                r.elapsed = duration;
                r.paused = true;
                this.onEnd?.(i);
            } else if (loopMode !== 'none') {
                // keep the number small; the clock is periodic
                r.elapsed %= loopMode === 'repeat' ? duration : duration * 2;
            }
        });
        return advanced;
    }

    /**
     * Writes every value an animation writes at a time on its clock, whoever owns it, without
     * touching its playback: an authoring tool's preview. Camera poses are left out; the tool
     * places the view.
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
                if (!('camera' in track.target && POSE_VALUES.includes(name))) {
                    this.write(track.target, name, result.slice(offset, offset + size));
                }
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
                    const value = result.slice(offset, offset + size);
                    if (index === this._view && 'camera' in track.target && POSE_VALUES.includes(name)) {
                        this.pose.camera = track.target.camera;
                        if (name === 'fov') this.pose.fov = value[0];
                        else this.pose[name as 'position' | 'lookAt'] = value;
                    } else {
                        this.write(track.target, name, value);
                    }
                }
                offset += size;
            });
        }
    }
}

export type { AnimatedPose, ValueWriter };
export { AnimationPlayer };
