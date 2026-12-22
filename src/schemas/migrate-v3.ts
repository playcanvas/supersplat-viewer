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
    Start,
    Vec3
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
     * track's first key: the v2 viewer's framing camera needs the bounds.
     */
    bounds?: SceneBounds;
};

// The fov the v2 viewer framed the scene with when the document had no camera
const DEFAULT_FOV = 85;

// Seconds the v2 viewer's made-up orbit and figure-8 took to go round
const IDLE_DURATION = 20;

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

// One v2 camera track as a v3 animation moving the tour camera: the position of the node it looks
// at (v2's target), its own node's position relative to that (its child), and its field of view,
// each splined as v2 splined them (each value is its own curve, so three tracks play as v2's one;
// a spline is linear in its keys, so the camera's keys less the target's play v2's camera less
// v2's target, exactly). Times move from frames to
// seconds, and the animation keeps the frame rate as the grid editors snap to. A repeating track
// whose last key lands exactly on its duration loops in v2 over one extra second (`anim-state.ts`
// in v1.44.0), which only shapes the spline's end tangents, so the track's period (its duration)
// gains that second, while the animation's clock keeps v2's duration, where v2 wraps
const migrateAnimTrack = (track: AnimTrackV2, tour: { node: number; target: number; camera: number }): Animation => {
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
                target: { node: tour.target },
                ...curve,
                keyframes: { times, values: { position: keyframes.values.target.slice() } }
            },
            {
                target: { node: tour.node },
                ...curve,
                keyframes: {
                    times: times.slice(),
                    values: { position: keyframes.values.position.map((v, k) => v - keyframes.values.target[k]) }
                }
            },
            {
                target: { camera: tour.camera },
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
        elements.splat = [{ node: 0, gsplat: 0 }];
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
    const cameras: Camera[] = [];
    // a camera on a node of its own, named by the node: an element is called what its node is
    const addCamera = (pose: CameraPose, camera: Partial<Camera> = {}, name?: string) => {
        const placed = placeCamera(pose, nodes.length);
        nodes[0].children = [...(nodes[0].children ?? []), nodes.length];
        nodes.push(name ? { name, ...placed.node } : placed.node);
        cameras.push({ ...placed.camera, ...camera });
        return cameras.length - 1;
    };
    poses.forEach((pose) => addCamera(pose));
    if (cameras.length > 0) start.camera = 0;

    // The camera tracks move a locked camera of their own, "Tour", which hands the view to camera
    // 0 when the user takes over, as the v2 viewer's one camera did. Every other v2 scene animated
    // from its first frame: a camera outside the bounds orbited its target, one inside traced a
    // small figure-8 (v1.44.0 `camera-manager.ts`). That's an `auto` generated animation, which the
    // viewer makes as it loads, after the authored ones so their indices hold. The tour looks at a
    // node of its own, "Tour target", which stands for v2's target and is its parent, so its path
    // and keys are relative to it. The two rest at camera 0's pose for the made-up animation, else
    // at the first pose of the animation the scene starts with, else of the first track
    const madeUp = !gsaf && !(v2.startMode === 'animTrack' && v2.animTracks.length > 0) && poses.length > 0;
    const tracks: AnimTrackV2[] = v2.animTracks.slice();
    const startTrack = !gsaf && v2.startMode === 'animTrack' ? tracks[0] : undefined;
    const restTrack = madeUp ? undefined : [startTrack, ...tracks].find((t) => t && t.keyframes.times.length > 0);
    let tour: { node: number; target: number; camera: number } | null = null;
    if (cameras.length > 0 && (tracks.length > 0 || madeUp)) {
        const keyed = restTrack?.keyframes.values;
        const pose: CameraPose = keyed
            ? {
                  position: [keyed.position[0], keyed.position[1], keyed.position[2]],
                  lookAt: [keyed.target[0], keyed.target[1], keyed.target[2]],
                  fov: keyed.fov[0]
              }
            : poses[0];
        const node = nodes.length;
        const target = node + 1;
        nodes[0].children = [...(nodes[0].children ?? []), target];
        const [px, py, pz] = pose.position;
        const [lx, ly, lz] = pose.lookAt;
        const relative: Vec3 = [px - lx, py - ly, pz - lz];
        nodes.push(
            { name: 'Tour', transform: { position: relative }, lookAt: { node: target } },
            { name: 'Tour target', transform: { position: [...pose.lookAt] }, children: [node] }
        );
        cameras.push({ node, fov: pose.fov, controls: { modes: [], takeover: 0 } });
        nodes[cameras[0].node] = { name: 'Camera', ...nodes[cameras[0].node] };
        tour = { node, target, camera: cameras.length - 1 };
    }

    // each annotation on a node of its own at its position, siblings under a node "Annotations"
    // with the scene's annotation camera, "Camera", each arriving at its own view: v2's camera pose,
    // orbiting at the annotation's depth along the view rather than about the authored target
    // (often a hair in front of the lens or far past the subject; the pose is the same). One whose
    // annotation is behind it keeps the authored target. The camera moves there in orbit, longer
    // for a longer move, as v2 did, and its home is camera 0's pose, where v2's Reset went
    const annotations: Annotation[] = [];
    let annotationCamera: number | undefined;
    if (v2.annotations.length > 0) {
        const group = nodes.length;
        nodes[0].children = [...(nodes[0].children ?? []), group];
        nodes.push({ name: 'Annotations', children: [] });
        const first = v2.annotations[0].camera.initial;
        const placed = placeCamera(poses[0] ?? { position: [...first.position], lookAt: [...first.target], fov: first.fov }, nodes.length);
        nodes[group].children!.push(nodes.length);
        nodes.push({ name: 'Camera', ...placed.node });
        cameras.push({ ...placed.camera, controls: { mode: 'orbit' }, transition: { type: 'blend' } });
        const camera = cameras.length - 1;
        annotationCamera = camera;
        for (const a of v2.annotations) {
            const { position, target, fov } = a.camera.initial;
            const direction = target.map((v, i) => v - position[i]);
            const length = Math.hypot(...direction);
            const depth =
                length > 0 ? a.position.reduce((sum, v, i) => sum + (v - position[i]) * direction[i], 0) / length : 0;
            const focus = depth > 1e-3 ? position.map((v, i) => v + (direction[i] / length) * depth) : [...target];
            // in the annotation's node's space
            const local = (p: number[]) => p.map((v, i) => v - a.position[i]) as [number, number, number];
            const view: Annotation['view'] = { position: local(position), target: local(focus) };
            if (fov !== cameras[camera].fov) view.fov = fov;
            const node = nodes.length;
            nodes[group].children!.push(node);
            nodes.push({ transform: { position: [...a.position] } });
            annotations.push({ node, title: a.title, text: a.text, view });
        }
    }
    if (cameras.length > 0) elements.camera = cameras;
    if (annotations.length > 0) elements.annotation = annotations;

    if (collisionUrl) {
        if (fileName(collisionUrl).endsWith('.glb')) {
            assets.mesh = [{ url: collisionUrl }];
            elements.collision = [{ node: 0, mesh: 0 }];
        } else {
            assets.voxel = [{ url: collisionUrl }];
            elements.collision = [{ node: 0, voxel: 0 }];
        }
    }

    const animations = tour ? tracks.map((track) => migrateAnimTrack(track, tour)) : [];
    if (madeUp && tour) {
        animations.push({
            name: 'Idle',
            controllable: true,
            duration: IDLE_DURATION,
            loopMode: 'repeat',
            tracks: [{ target: { node: tour.node }, generate: 'auto', duration: IDLE_DURATION, loopMode: 'repeat' }]
        });
    }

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
    } else if (gsaf) {
        // a still sequence: nothing starts
    } else if (tour && (v2.startMode === 'animTrack' || madeUp)) {
        // the scene starts on its first track, or the made-up one, through the tour camera
        const index = madeUp ? animations.length - 1 : 0;
        start.animations = [index];
        start.camera = tour.camera;
    }

    // the v2 viewer offered only the animation it played: the others stay in the document, not
    // controllable, so the timeline lists just that one, and shows it first as the first listed
    // that starts. With none started, each stays controllable
    const played = start.animations?.[0];
    if (played !== undefined || gsaf) {
        animations.forEach((animation, i) => {
            animation.controllable = i === played;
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
    if (annotationCamera !== undefined) result.annotationCamera = annotationCamera;

    return result;
};

export type { MigrationInputs, SceneBounds };
export { gsplatFormatOf, migrateV2toV3 };
