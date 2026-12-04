import type { AnimTrack as AnimTrackV2, ExperienceSettings as V2 } from './v2';
import type { Animation, Annotation, Assets, Camera, Elements, ExperienceSettingsV3, GsplatFormat, Start } from './v3';

/**
 * What migrating a v2 document needs besides the document: the asset urls the bootstrap passed
 * the viewer, which v2 kept outside the settings, and the duration of an animated GSAF sequence,
 * which is in the sequence's header. The output depends only on these and the document.
 */
type MigrationInputs = {
    /** The splat url. */
    contentUrl?: string;
    /** A name for the splat when its url has none (a `data:` uri); its extension gives the format. */
    contentFilename?: string;
    /** The equirectangular skybox url. */
    skyboxUrl?: string;
    /** The collision url: a `.glb` is a mesh, anything else voxels. */
    collisionUrl?: string;
    /**
     * Seconds, for a GSAF content url whose sequence has more than one frame. It becomes a
     * controllable animation playing the sequence at its natural speed. Leave it out for a
     * still sequence, or when the content is not GSAF.
     */
    gsafDuration?: number;
};

// The name a url or filename ends in, lower case, without a query or fragment
const fileName = (url: string) => {
    const path = url.startsWith('data:') ? '' : url.split(/[?#]/)[0];
    return (path.split('/').pop() ?? '').toLowerCase();
};

/**
 * The format a v2 content url names by its extension. Migration is the only place a format is
 * inferred, once; an extension no format matches is kept as the format, which the viewer does
 * not load.
 *
 * @param url - The content url.
 * @param filename - Its name, when the url has none.
 * @returns The splat format.
 */
const gsplatFormatOf = (url: string, filename?: string): GsplatFormat => {
    const name = filename ? filename.toLowerCase() : fileName(url);
    if (name === 'lod-meta.json') return 'streamed-sog';
    // an unbundled SOG names its meta.json
    if (name.endsWith('.sog') || name === 'meta.json') return 'sog';
    if (name.endsWith('.ply')) return 'ply';
    if (name.endsWith('.spz')) return 'spz';
    if (name.endsWith('.lcc2')) return 'lcc2';
    if (name.endsWith('.gsaf')) return 'gsaf';
    return (name.split('.').pop() ?? '') as GsplatFormat;
};

// One v2 camera track as a v3 animation on camera 0. Times move from frames to seconds. A
// repeating track whose last key lands exactly on its duration loops in v2 over one extra frame,
// so the track's period (its duration) gains that frame, while the animation's clock keeps v2's
// duration, where v2 wraps
const migrateAnimTrack = (track: AnimTrackV2): Animation => {
    const { duration, frameRate, loopMode, smoothness, keyframes } = track;
    const times = keyframes.times.map((t) => t / frameRate);
    const extra = loopMode === 'repeat' && times[times.length - 1] === duration ? 1 / frameRate : 0;
    return {
        name: track.name,
        controllable: true,
        duration,
        loopMode,
        tracks: [
            {
                target: { camera: 0 },
                duration: duration + extra,
                loopMode,
                // v2 validated 'step' but always played a spline
                interpolation: 'spline',
                smoothness,
                keyframes: {
                    times,
                    values: {
                        position: keyframes.values.position.slice(),
                        lookAt: keyframes.values.target.slice(),
                        fov: keyframes.values.fov.slice()
                    }
                }
            }
        ]
    };
};

/**
 * Migrates a v2 document to v3, as `docs/experience-settings-v3.md` §3 describes. Mechanical and
 * deterministic: v2 indices stay v3 indices, one top-level node with no transform holds
 * everything (so world positions are unchanged), and every asset table has at most one entry.
 * Does not mutate its input.
 *
 * @param v2 - A valid v2 document.
 * @param inputs - The bootstrap's asset urls and an animated GSAF's duration.
 * @returns The v3 document.
 */
const migrateV2toV3 = (v2: V2, inputs: MigrationInputs = {}): ExperienceSettingsV3 => {
    const { contentUrl, contentFilename, skyboxUrl, collisionUrl, gsafDuration } = inputs;

    const assets: Assets = {};
    const elements: Elements = {};
    const start: Start = {};

    // the splat, at the top-level node
    if (contentUrl) {
        assets.gsplat = [{ url: contentUrl, format: gsplatFormatOf(contentUrl, contentFilename) }];
        elements.splat = [{ node: 0, gsplat: 0, weight: 1 }];
    }

    // cameras keep their indices; with none, the first key of the first track places camera 0
    const cameras: Camera[] = v2.cameras.map(({ initial }) => ({
        node: 0,
        position: [...initial.position],
        lookAt: [...initial.target],
        fov: initial.fov
    }));
    const track0 = v2.animTracks[0];
    if (cameras.length === 0 && track0 && track0.keyframes.times.length > 0) {
        const { position, target, fov } = track0.keyframes.values;
        cameras.push({
            node: 0,
            position: [position[0], position[1], position[2]],
            lookAt: [target[0], target[1], target[2]],
            fov: fov[0]
        });
    }
    if (cameras.length > 0) {
        elements.camera = cameras;
        start.camera = 0;
    }

    const annotations: Annotation[] = v2.annotations.map((a) => ({
        node: 0,
        position: [...a.position],
        title: a.title,
        text: a.text,
        view: {
            position: [...a.camera.initial.position],
            lookAt: [...a.camera.initial.target],
            fov: a.camera.initial.fov
        }
    }));
    if (annotations.length > 0) elements.annotation = annotations;

    if (v2.soundUrl) {
        assets.audio = [{ url: v2.soundUrl }];
        elements.sound = [{ audio: 0, gain: 1, loop: true, autoplay: true }];
    }

    if (collisionUrl) {
        if (fileName(collisionUrl).endsWith('.glb')) {
            assets.mesh = [{ url: collisionUrl }];
            elements.collision = [{ node: 0, mesh: 0 }];
        } else {
            assets.voxel = [{ url: collisionUrl }];
            elements.collision = [{ node: 0, voxel: 0 }];
        }
    }

    const animations = v2.animTracks.map(migrateAnimTrack);

    // an animated GSAF plays its sequence on a controllable animation of its own, after the
    // camera tracks so their indices hold. The v2 viewer played the sequence and never the camera
    // track, so the sequence is the one that starts
    const sequence = !!contentUrl && gsplatFormatOf(contentUrl, contentFilename) === 'gsaf' && (gsafDuration ?? 0) > 0;
    if (sequence) {
        animations.push({
            name: 'Sequence',
            controllable: true,
            duration: gsafDuration,
            loopMode: 'repeat',
            tracks: [
                {
                    target: { splat: 0 },
                    duration: gsafDuration,
                    loopMode: 'repeat',
                    interpolation: 'linear',
                    keyframes: { times: [0, gsafDuration], values: { time: [0, gsafDuration] } }
                }
            ]
        });
        start.animations = [animations.length - 1];
        start.timeline = animations.length - 1;
    } else if (v2.startMode === 'animTrack' && animations.length > 0) {
        start.animations = [0];
        start.timeline = 0;
    }

    const result: ExperienceSettingsV3 = {
        version: 3,
        assets,
        rendering: {
            tonemapping: v2.tonemapping,
            highPrecisionRendering: v2.highPrecisionRendering,
            postEffects: structuredClone(v2.postEffectSettings)
        },
        background: {
            color: [...v2.background.color]
        },
        nodes: [{}],
        elements
    };

    if (skyboxUrl) {
        assets.image = [{ url: skyboxUrl }];
        result.background.skybox = { type: 'image', image: 0 };
    }
    if (animations.length > 0) result.animations = animations;
    if (Object.keys(start).length > 0) result.start = start;

    return result;
};

export type { MigrationInputs };
export { gsplatFormatOf, migrateV2toV3 };
