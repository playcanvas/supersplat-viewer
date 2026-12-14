import { createFigure8Track } from '../animation/create-figure8-track';
import { createRotateTrack } from '../animation/create-rotate-track';
import { eulerAngles, lookRotation } from '../scene/look-rotation';

import type { AnimTrack as AnimTrackV2, ExperienceSettings as V2 } from './v2';
import type {
    Animation,
    Annotation,
    Assets,
    Camera,
    CameraPose,
    Elements,
    ExperienceSettingsV3,
    GsplatFormat,
    SceneNode,
    Start
} from './v3';

/** An axis-aligned box in world space, as the v2 viewer measured the splat. */
type SceneBounds = {
    center: [number, number, number];
    halfExtents: [number, number, number];
};

/**
 * What migrating a v2 document needs besides the document: the asset urls the bootstrap passed
 * the viewer, which v2 kept outside the settings, the duration of an animated GSAF sequence,
 * which is in the sequence's header, and the splat's bounds, which the v2 viewer measured to
 * place a camera and make up an animation when the document had none. The output depends only on
 * these and the document.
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
    /**
     * The splat's bounds in world space (its aabb through the entity transform the v2 viewer
     * gave its format). Without them, a document with no camera takes camera 0 from its first
     * track's first key, and one with no started track starts no animation: the v2 viewer's
     * framing camera and orbit or figure-8 animation need the bounds.
     */
    bounds?: SceneBounds;
};

// The fov the v2 viewer framed the scene with when the document had no camera
const DEFAULT_FOV = 85;

// The v2 viewer's framing camera: looking at the bounds' centre from (2, 1, 2), far enough back
// for the bounds' half diagonal to fill the fov
const frameCamera = ({ center, halfExtents }: SceneBounds, fov: number): CameraPose => {
    const size = Math.hypot(...halfExtents);
    const distance = size / Math.sin((fov / 180) * Math.PI * 0.5);
    const k = distance / Math.hypot(2, 1, 2);
    return {
        position: [center[0] + 2 * k, center[1] + k, center[2] + 2 * k],
        lookAt: [...center],
        fov
    };
};

// A v2 camera pose as a node of its own and the camera on it: the node at the position, turned to
// look at the target, the camera's focus the distance to it
const placeCamera = (pose: CameraPose, node: number): { node: SceneNode; camera: Camera } => {
    const direction = pose.lookAt.map((v, i) => v - pose.position[i]);
    return {
        node: {
            transform: { position: [...pose.position], rotation: eulerAngles(lookRotation(direction)) }
        },
        // a target on the camera has no direction; orbit's centre then sits a unit ahead
        camera: { node, fov: pose.fov, focus: Math.hypot(...direction) || 1 }
    };
};

// Whether a point is inside the bounds, edges included, as the engine's BoundingBox tests it
const contains = ({ center, halfExtents }: SceneBounds, p: number[]) =>
    p.every((v, i) => v >= center[i] - halfExtents[i] && v <= center[i] + halfExtents[i]);

const point = (p: number[]) => ({ x: p[0], y: p[1], z: p[2] });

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
    // an unbundled SOG names its meta.json; v2 read any other .json as one too
    if (name.endsWith('.sog') || name.endsWith('.json')) return 'sog';
    if (name.endsWith('.ply')) return 'ply';
    if (name.endsWith('.spz')) return 'spz';
    if (name.endsWith('.lcc2')) return 'lcc2';
    if (name.endsWith('.gsaf')) return 'gsaf';
    return (name.split('.').pop() ?? '') as GsplatFormat;
};

// One v2 camera track as a v3 animation moving camera 0: its node's position and the point it
// looks at, and its field of view, each splined as v2 splined them (each value is its own curve,
// so two tracks play as v2's one). Times move from frames to seconds, and the animation keeps the
// frame rate as the grid editors snap to. A repeating track whose last key lands exactly on its
// duration loops in v2 over one extra second (`anim-state.ts` in v1.44.0), which only shapes the
// spline's end tangents, so the track's period (its duration) gains that second, while the
// animation's clock keeps v2's duration, where v2 wraps
const migrateAnimTrack = (track: AnimTrackV2, cameraNode: number): Animation => {
    const { duration, frameRate, loopMode, smoothness, keyframes } = track;
    const times = keyframes.times.map((t) => t / frameRate);
    const extra = loopMode === 'repeat' && keyframes.times[keyframes.times.length - 1] / frameRate === duration ? 1 : 0;
    const curve = {
        duration: duration + extra,
        loopMode,
        // v2 validated 'step' but always played a spline
        interpolation: 'spline' as const,
        smoothness
    };
    return {
        name: track.name,
        controllable: true,
        duration,
        loopMode,
        frameRate,
        tracks: [
            {
                target: { node: cameraNode },
                ...curve,
                keyframes: {
                    times,
                    values: {
                        position: keyframes.values.position.slice(),
                        lookAt: keyframes.values.target.slice()
                    }
                }
            },
            {
                target: { camera: 0 },
                ...curve,
                keyframes: { times: times.slice(), values: { fov: keyframes.values.fov.slice() } }
            }
        ]
    };
};

/**
 * Migrates a v2 document to v3, as `docs/experience-settings-v3.md` §3 describes. Mechanical and
 * deterministic: v2 indices stay v3 indices, one top-level node with no transform holds
 * everything (so world positions are unchanged), each camera on a child node of its own, and
 * every asset table has at most one entry.
 * Does not mutate its input.
 *
 * @param v2 - A valid v2 document.
 * @param inputs - The bootstrap's asset urls and an animated GSAF's duration.
 * @returns The v3 document.
 */
const migrateV2toV3 = (v2: V2, inputs: MigrationInputs = {}): ExperienceSettingsV3 => {
    const { contentUrl, contentFilename, skyboxUrl, collisionUrl, gsafDuration, bounds } = inputs;
    const gsaf = !!contentUrl && gsplatFormatOf(contentUrl, contentFilename) === 'gsaf';

    const assets: Assets = {};
    const elements: Elements = {};
    const start: Start = {};

    // the splat, at the top-level node
    if (contentUrl) {
        assets.gsplat = [{ url: contentUrl, format: gsplatFormatOf(contentUrl, contentFilename) }];
        elements.splat = [{ node: 0, gsplat: 0, opacity: 1 }];
    }

    // cameras keep their indices. With none, the v2 viewer framed the bounds; without the
    // bounds, the first key of the first track places camera 0
    const poses: CameraPose[] = v2.cameras.map(({ initial }) => ({
        position: [...initial.position],
        lookAt: [...initial.target],
        fov: initial.fov
    }));
    const track0 = v2.animTracks[0];
    if (poses.length === 0 && bounds) {
        poses.push(frameCamera(bounds, DEFAULT_FOV));
    } else if (poses.length === 0 && track0 && track0.keyframes.times.length > 0) {
        const { position, target, fov } = track0.keyframes.values;
        poses.push({
            position: [position[0], position[1], position[2]],
            lookAt: [target[0], target[1], target[2]],
            fov: fov[0]
        });
    }
    // camera i on node i + 1, a child of the top-level node
    const nodes: SceneNode[] = [{}];
    const placed = poses.map((pose, i) => placeCamera(pose, i + 1));
    if (placed.length > 0) {
        nodes[0].children = placed.map((_, i) => i + 1);
        placed.forEach((p) => nodes.push(p.node));
        elements.camera = placed.map((p) => p.camera);
        start.camera = 0;
    }
    const cameraNode = 1;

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
        // the v2 viewer played it once, from the first click
        elements.sound = [{ audio: 0, gain: 1, loop: false, autoplay: true }];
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

    const animations = v2.animTracks.map((track) => migrateAnimTrack(track, cameraNode));

    // an animated GSAF plays its sequence on a controllable animation of its own, after the
    // camera tracks so their indices hold. The v2 viewer never animated the camera of GSAF
    // content, still or animated, so only the sequence starts
    const sequence = gsaf && (gsafDuration ?? 0) > 0;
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
    } else if (gsaf) {
        // a still sequence: nothing starts
    } else if (v2.startMode === 'animTrack' && animations.length > 0) {
        start.animations = [0];
        start.timeline = 0;
    } else if (bounds && poses.length > 0) {
        // Every other v2 scene animated from its first frame: a camera outside the bounds orbits
        // its target, one inside traces a small figure-8 (v1.44.0 `camera-manager.ts`). The
        // animation joins the document, after the authored tracks so their indices hold
        const home = poses[0];
        const object = !contains(bounds, home.position);
        const track = (object ? createRotateTrack : createFigure8Track)(
            point(home.position),
            point(home.lookAt),
            home.fov
        );
        animations.push({ ...migrateAnimTrack(track, cameraNode), name: object ? 'Orbit' : 'Figure 8' });
        start.animations = [animations.length - 1];
        start.timeline = animations.length - 1;
    }

    // the v2 viewer offered only the animation it played: the others stay in the document, not
    // controllable, so the timeline lists just that one. Still undecided without the bounds
    if (start.timeline !== undefined || gsaf) {
        animations.forEach((animation, i) => {
            animation.controllable = i === start.timeline;
        });
    }

    const result: ExperienceSettingsV3 = {
        version: 3,
        assets,
        rendering: { highPrecisionRendering: v2.highPrecisionRendering },
        // one look, every camera's
        looks: [
            {
                name: 'Default',
                // `none` renders as `linear` does, the viewer's exposure being 1, so v3 has only `linear`
                tonemapping: v2.tonemapping === 'none' ? 'linear' : v2.tonemapping,
                postEffects: structuredClone(v2.postEffectSettings)
            }
        ],
        background: {
            color: [...v2.background.color]
        },
        nodes,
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

export type { MigrationInputs, SceneBounds };
export { gsplatFormatOf, migrateV2toV3 };
