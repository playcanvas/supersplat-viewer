import type { Entity } from 'playcanvas';
import { Vec3 } from 'playcanvas';

import type { AssetResolver } from './scene/assets';
import type { SceneGraph } from './scene/scene-graph';
import type { ExperienceSettings, Sound } from './settings';

// The range of pitch browsers play (the schema's)
const MIN_PITCH = 0.25;
const MAX_PITCH = 4;

// Seconds a gain change eases over, so a fade written each frame doesn't click
const GAIN_EASE = 0.015;

// The gestures that let a page play sound
const GESTURES = ['pointerdown', 'keydown', 'touchend'];

/** A sound element's playback: its streamed media element, routed through Web Audio. */
type Voice = {
    url: string;
    media: HTMLAudioElement;
    // made once the audio context is, which a gesture allows
    source: MediaElementAudioSourceNode | null;
    gain: GainNode | null;
    panner: PannerNode | null;
    // whether it should be playing: playSound, or autoplay as the experience starts
    wanted: boolean;
};

/** The state of a sound, for checks. */
type SoundState = {
    playing: boolean;
    time: number;
    gain: number;
    pitch: number;
    // world units, a 3D sound's; null for one played flat
    distance: number | null;
    position: [number, number, number] | null;
};

const point = new Vec3();
const forward = new Vec3();
const up = new Vec3();

const clampPitch = (pitch: number) => Math.min(MAX_PITCH, Math.max(MIN_PITCH, pitch));

/**
 * The document's sounds: each streams from a media element through Web Audio, so a long file starts
 * without decoding it whole. A sound with a `distance` is 3D, an HRTF panner at its node heard up
 * to `distance` away; the listener is the viewer camera. Without one it plays flat. Nothing plays
 * while an authoring tool edits; playing, `autoplay` sounds start as soon as the page may play
 * sound (the first gesture), as do sounds `playSound` asked for before then.
 */
class Sounds {
    private context: AudioContext | null = null;

    private voices: (Voice | null)[] = [];

    private sounds: readonly Sound[] = [];

    // gain and pitch as an animation or a `set` wrote them, over each sound's own
    private animated = new Map<string, number>();

    private playing = false;

    private destroyed = false;

    constructor(
        private resolveAsset: AssetResolver,
        private graph: SceneGraph,
        private camera: Entity
    ) {
        for (const name of GESTURES) window.addEventListener(name, this.kick, { capture: true });
    }

    /** Takes the document's sounds: a sound whose file changed streams the new one; others keep playing. */
    apply(settings: ExperienceSettings) {
        const sounds = settings.elements?.sound ?? [];
        const audio = settings.assets.audio ?? [];
        // a removed sound stops
        for (let i = sounds.length; i < this.voices.length; i++) this.release(i);
        this.voices.length = sounds.length;
        sounds.forEach((sound, index) => {
            const url = audio[sound.audio]?.url ?? '';
            let voice = this.voices[index] ?? null;
            if (voice && voice.url !== url) {
                this.release(index);
                voice = null;
            }
            this.voices[index] = voice ?? (url ? this.make(url, index) : null);
        });
        this.sounds = sounds;
        this.voices.forEach((voice, index) => voice && this.configure(voice, index));
    }

    /** Playing or editing: playing starts the `autoplay` sounds; editing stops every sound. */
    setPlaying(playing: boolean) {
        this.playing = playing;
        this.voices.forEach((voice, index) => {
            if (!voice) return;
            this.halt(voice);
            voice.wanted = playing && this.sounds[index].autoplay;
        });
        if (playing) this.start();
    }

    /** Plays a sound from its start, once the page may play sound; ignored while editing. */
    play(index: number) {
        const voice = this.voices[index];
        if (!voice || !this.playing) return;
        this.halt(voice);
        voice.wanted = true;
        this.start();
    }

    /** Stops a sound. */
    stop(index: number) {
        const voice = this.voices[index];
        if (!voice) return;
        this.halt(voice);
        voice.wanted = false;
    }

    /** A sound's `gain` or `pitch` as an animation writes it. */
    setAnimated(index: number, name: string, value: number) {
        this.animated.set(`${index}:${name}`, value);
        const voice = this.voices[index];
        if (voice) this.level(voice, index);
    }

    /** A sound's `gain` or `pitch` as it is now, for a `set` to move from. */
    value(index: number, name: string): number | null {
        const sound = this.sounds[index];
        if (!sound || (name !== 'gain' && name !== 'pitch')) return null;
        return this.animated.get(`${index}:${name}`) ?? (name === 'gain' ? sound.gain : (sound.pitch ?? 1));
    }

    /** Every sound's gain and pitch back to its own. */
    clearAnimated() {
        this.animated.clear();
        this.voices.forEach((voice, index) => voice && this.level(voice, index));
    }

    /** The listener at the camera and each 3D sound at its node, once the camera is placed for the frame. */
    update() {
        const { context } = this;
        if (!context || context.state !== 'running') return;
        const { listener } = context;
        const at = this.camera.getPosition();
        forward.copy(this.camera.forward);
        up.copy(this.camera.up);
        if (listener.positionX) {
            const t = context.currentTime;
            listener.positionX.setValueAtTime(at.x, t);
            listener.positionY.setValueAtTime(at.y, t);
            listener.positionZ.setValueAtTime(at.z, t);
            listener.forwardX.setValueAtTime(forward.x, t);
            listener.forwardY.setValueAtTime(forward.y, t);
            listener.forwardZ.setValueAtTime(forward.z, t);
            listener.upX.setValueAtTime(up.x, t);
            listener.upY.setValueAtTime(up.y, t);
            listener.upZ.setValueAtTime(up.z, t);
        } else {
            listener.setPosition(at.x, at.y, at.z);
            listener.setOrientation(forward.x, forward.y, forward.z, up.x, up.y, up.z);
        }
        this.voices.forEach((voice, index) => {
            const node = this.sounds[index]?.node;
            if (!voice?.panner || node === undefined) return;
            this.place(voice.panner, node);
        });
    }

    /** A sound's state, for checks. */
    state(index: number): SoundState | null {
        const voice = this.voices[index];
        const sound = this.sounds[index];
        if (!voice || !sound) return null;
        const spatial = sound.distance !== undefined && sound.node !== undefined;
        const position = spatial ? this.graph.worldPosition(sound.node!, point) : null;
        return {
            playing: !voice.media.paused && this.context?.state === 'running',
            time: voice.media.currentTime,
            gain: voice.gain?.gain.value ?? this.value(index, 'gain')!,
            pitch: voice.media.playbackRate,
            distance: voice.panner ? voice.panner.maxDistance : null,
            position: position ? [position.x, position.y, position.z] : null
        };
    }

    destroy() {
        this.destroyed = true;
        for (const name of GESTURES) window.removeEventListener(name, this.kick, { capture: true });
        this.voices.forEach((_, index) => this.release(index));
        this.voices = [];
        void this.context?.close().catch(() => {
            // already closed
        });
        this.context = null;
    }

    // A media element streaming a sound's file, resolved as the document's other assets are
    private make(url: string, index: number): Voice {
        const media = new Audio();
        media.crossOrigin = 'anonymous';
        media.preload = 'auto';
        // pitch is a playback rate that changes the pitch, as a motor revving
        media.preservesPitch = false;
        (media as unknown as { webkitPreservesPitch: boolean }).webkitPreservesPitch = false;
        const voice: Voice = { url, media, source: null, gain: null, panner: null, wanted: false };
        media.addEventListener('ended', () => {
            voice.wanted = false;
        });
        void this.resolveAsset.resolve(url).then(
            (resolved) => {
                if (this.destroyed || this.voices[index] !== voice) return;
                media.src = resolved;
                if (voice.wanted) this.start();
            },
            (err: Error) => console.warn(`Failed to load sound ${url}:`, err)
        );
        return voice;
    }

    // A voice's gain and pitch as they are now
    private level(voice: Voice, index: number) {
        voice.media.playbackRate = clampPitch(this.value(index, 'pitch')!);
        const { context } = this;
        if (context && voice.gain) voice.gain.gain.setTargetAtTime(this.value(index, 'gain')!, context.currentTime, GAIN_EASE);
    }

    // A voice's routing from its sound: through its gain, and a panner when it is 3D
    private configure(voice: Voice, index: number) {
        const sound = this.sounds[index];
        if (!sound) return;
        voice.media.loop = sound.loop;
        const { context } = this;
        if (context && !voice.source) {
            voice.source = context.createMediaElementSource(voice.media);
            voice.gain = new GainNode(context, { gain: this.value(index, 'gain')! });
            voice.source.connect(voice.gain);
        }
        this.level(voice, index);
        if (!context) return;
        const spatial = sound.distance !== undefined && sound.node !== undefined;
        voice.gain!.disconnect();
        if (spatial) {
            voice.panner ??= new PannerNode(context, {
                panningModel: 'HRTF',
                // the only model that reaches silence, at maxDistance
                distanceModel: 'linear',
                rolloffFactor: 1
            });
            const reach = sound.distance! * this.graph.worldScale(sound.node);
            voice.panner.maxDistance = reach;
            voice.panner.refDistance = reach / 10;
            this.place(voice.panner, sound.node!);
            voice.gain!.connect(voice.panner).connect(context.destination);
        } else {
            voice.panner?.disconnect();
            voice.panner = null;
            voice.gain!.connect(context.destination);
        }
    }

    private place(panner: PannerNode, node: number) {
        const p = this.graph.worldPosition(node, point);
        if (panner.positionX) {
            const t = panner.context.currentTime;
            panner.positionX.setValueAtTime(p.x, t);
            panner.positionY.setValueAtTime(p.y, t);
            panner.positionZ.setValueAtTime(p.z, t);
        } else {
            panner.setPosition(p.x, p.y, p.z);
        }
    }

    // Starts the wanted sounds, if the page has had a gesture already; else the first gesture does
    private start() {
        const activation = (navigator as Navigator & { userActivation?: { hasBeenActive: boolean } }).userActivation;
        if (activation?.hasBeenActive) this.kick();
    }

    // Makes and resumes the audio context, then plays the sounds wanted and not playing
    private kick = () => {
        if (this.destroyed || !this.voices.some((v) => v?.wanted && v.media.paused)) return;
        if (!this.context) {
            try {
                this.context = new AudioContext();
            } catch {
                return;
            }
            this.voices.forEach((voice, index) => voice && this.configure(voice, index));
        }
        const { context } = this;
        void context.resume().then(
            () => {
                if (this.destroyed || this.context !== context) return;
                this.update();
                for (const voice of this.voices) {
                    if (!voice?.wanted || !voice.media.paused || !voice.media.src) continue;
                    voice.media.play().catch(() => {
                        // not allowed yet: the next gesture tries again
                    });
                }
            },
            () => {
                // not allowed yet: the next gesture tries again
            }
        );
    };

    // Stops a voice and rewinds it
    private halt(voice: Voice) {
        voice.media.pause();
        if (voice.media.readyState > 0) voice.media.currentTime = 0;
    }

    private release(index: number) {
        const voice = this.voices[index];
        if (!voice) return;
        voice.media.pause();
        voice.media.removeAttribute('src');
        voice.media.load();
        voice.source?.disconnect();
        voice.gain?.disconnect();
        voice.panner?.disconnect();
        this.voices[index] = null;
    }
}

export type { SoundState };
export { Sounds };
