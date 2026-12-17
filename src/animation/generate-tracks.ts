// Generated tracks (`generate`): the camera path the viewer makes from where the camera rests, as
// v1.44.0 made the orbit and figure 8 it played for a scene with no animation of its own. Made
// when the document is applied, so a change here reaches every document asking for one; the
// player only ever sees keyed tracks.

import { Quat, Vec3 } from 'playcanvas';

import { isKeyed } from '../schemas/v3';
import type { Animation, ExperienceSettingsV3, GeneratedTrack, Track } from '../schemas/v3';

import { createFigure8Track } from './create-figure8-track';
import { createRotateTrack } from './create-rotate-track';

/** An animation as the player plays it: every track keyed. */
type PlayedAnimation = Omit<Animation, 'tracks'> & { tracks: Track[] };

const rotation = new Quat();
const ahead = new Vec3();

/**
 * The keyed track a generated one plays: the node going round the path once per the track's
 * duration, looking at its camera's focus point, in the node's parent's space as the node rests.
 * `auto` orbits a camera resting outside the splats' bounds, and traces the figure 8 for one
 * inside.
 *
 * @param doc - The document.
 * @param track - The generated track.
 * @param inside - Whether its camera rests inside the splats' bounds, world space; `auto` asks.
 * @returns The keyed track, or null when its node places no camera.
 */
const generatedTrack = (doc: ExperienceSettingsV3, track: GeneratedTrack, inside: () => boolean): Track | null => {
    const { node } = track.target;
    const camera = doc.elements?.camera?.find((c) => c.node === node);
    if (!camera) return null;
    const { position = [0, 0, 0], rotation: euler = [0, 0, 0], scale = 1 } = doc.nodes[node]?.transform ?? {};
    rotation
        .setFromEulerAngles(euler[0], euler[1], euler[2])
        .transformVector(ahead.set(0, 0, -camera.focus * scale), ahead);
    const from = { x: position[0], y: position[1], z: position[2] };
    const to = { x: from.x + ahead.x, y: from.y + ahead.y, z: from.z + ahead.z };
    const path = track.generate === 'auto' ? (inside() ? 'figure8' : 'rotate') : track.generate;
    const made = (path === 'rotate' ? createRotateTrack : createFigure8Track)(from, to, camera.fov);
    const stretch = track.duration / made.duration;
    return {
        target: { node },
        duration: track.duration,
        loopMode: track.loopMode,
        interpolation: 'spline',
        smoothness: made.smoothness,
        keyframes: {
            times: made.keyframes.times.map((t) => (t / made.frameRate) * stretch),
            values: {
                position: made.keyframes.values.position.slice(),
                lookAt: made.keyframes.values.target.slice()
            }
        }
    };
};

/**
 * An animation as it plays: each generated track made, keyed.
 *
 * @param doc - The document.
 * @param animation - The animation.
 * @param inside - Whether a node rests inside the splats' bounds, world space; `auto` asks.
 * @returns The animation, every track keyed; the animation itself when none is generated.
 */
const playedAnimation = (
    doc: ExperienceSettingsV3,
    animation: Animation,
    inside: (node: number) => boolean
): PlayedAnimation => {
    if (animation.tracks.every(isKeyed)) return animation as PlayedAnimation;
    const tracks = animation.tracks.flatMap((track) => {
        if (isKeyed(track)) return [track];
        const made = generatedTrack(doc, track, () => inside(track.target.node));
        return made ? [made] : [];
    });
    return { ...animation, tracks };
};

/**
 * The animations as they play, each generated track made.
 *
 * @param doc - The document.
 * @param inside - Whether a node rests inside the splats' bounds, world space; `auto` asks.
 * @returns The animations.
 */
const playedAnimations = (doc: ExperienceSettingsV3, inside: (node: number) => boolean): PlayedAnimation[] =>
    (doc.animations ?? []).map((animation) => playedAnimation(doc, animation, inside));

export type { PlayedAnimation };
export { generatedTrack, playedAnimation, playedAnimations };
