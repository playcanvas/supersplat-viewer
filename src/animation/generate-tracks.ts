// Generated tracks (`generate`): the camera path the viewer makes from where the camera rests, as
// v1.44.0 made the orbit and figure 8 it played for a scene with no animation of its own. Made
// when the document is applied, so a change here reaches every document asking for one; the
// player only ever sees keyed tracks.

import { isKeyed } from '../schemas/v3';
import type { Animation, ExperienceSettingsV3, GeneratedTrack, Track } from '../schemas/v3';

import { createFigure8Track } from './create-figure8-track';
import { createRotateTrack } from './create-rotate-track';

/** An animation as the player plays it: every track keyed. */
type PlayedAnimation = Omit<Animation, 'tracks'> & { tracks: Track[] };

/**
 * Carries a point from the space one node is placed in (its parent's) into another's, as the nodes
 * rest. The same point for two nodes with one parent.
 */
type Carry = (point: number[], from: number, to: number) => number[];

const same: Carry = (point) => point;

/**
 * The keyed track a generated one plays: the camera's node going round the path once per the
 * track's duration, from where it rests, in the space it's placed in, about where the node it looks
 * at rests. The node looked at is left alone, free to rest or be keyed; a tour's camera is its
 * child, so the path is about its parent's origin and moves with it. `auto` orbits a camera resting
 * outside the splats' bounds, and traces the figure 8 for one inside.
 *
 * @param doc - The document.
 * @param track - The generated track.
 * @param inside - Whether its camera rests inside the splats' bounds, world space; `auto` asks.
 * @param carry - Carries a point between the spaces two nodes are placed in, as they rest; needed
 * when the node looked at isn't the camera node's sibling (its parent, say).
 * @returns The camera node's position track, or null when the node places no camera or looks at
 * no node.
 */
const generatedTrack = (
    doc: ExperienceSettingsV3,
    track: GeneratedTrack,
    inside: () => boolean,
    carry: Carry = same
): Track | null => {
    const { node } = track.target;
    const camera = doc.elements?.camera?.find((c) => c.node === node);
    const looked = doc.nodes[node]?.lookAt?.node;
    if (!camera || looked === undefined) return null;
    const rest = (index: number) => {
        const [x, y, z] = doc.nodes[index]?.transform?.position ?? [0, 0, 0];
        return { x, y, z };
    };
    const path = track.generate === 'auto' ? (inside() ? 'figure8' : 'rotate') : track.generate;
    const { x, y, z } = rest(looked);
    // the node looked at, in the camera node's space: its parent's origin, exactly, for a tour
    const parentLooked = doc.nodes[looked]?.children?.includes(node);
    const [tx, ty, tz] = parentLooked ? [0, 0, 0] : carry([x, y, z], looked, node);
    const made = (path === 'rotate' ? createRotateTrack : createFigure8Track)(
        rest(node),
        { x: tx, y: ty, z: tz },
        camera.fov
    );
    const stretch = track.duration / made.duration;
    return {
        target: { node },
        duration: track.duration,
        loopMode: track.loopMode,
        interpolation: 'spline',
        smoothness: made.smoothness,
        keyframes: {
            times: made.keyframes.times.map((t) => (t / made.frameRate) * stretch),
            values: { position: made.keyframes.values.position.slice() }
        }
    };
};

/**
 * An animation as it plays: each generated track made, keyed.
 *
 * @param doc - The document.
 * @param animation - The animation.
 * @param inside - Whether a node rests inside the splats' bounds, world space; `auto` asks.
 * @param carry - Carries a point between the spaces two nodes are placed in, as they rest.
 * @returns The animation, every track keyed; the animation itself when none is generated.
 */
const playedAnimation = (
    doc: ExperienceSettingsV3,
    animation: Animation,
    inside: (node: number) => boolean,
    carry: Carry = same
): PlayedAnimation => {
    if (animation.tracks.every(isKeyed)) return animation as PlayedAnimation;
    const tracks = animation.tracks.flatMap((track) => {
        if (isKeyed(track)) return [track];
        return generatedTrack(doc, track, () => inside(track.target.node), carry) ?? [];
    });
    return { ...animation, tracks };
};

/**
 * The animations as they play, each generated track made.
 *
 * @param doc - The document.
 * @param inside - Whether a node rests inside the splats' bounds, world space; `auto` asks.
 * @param carry - Carries a point between the spaces two nodes are placed in, as they rest.
 * @returns The animations.
 */
const playedAnimations = (
    doc: ExperienceSettingsV3,
    inside: (node: number) => boolean,
    carry: Carry = same
): PlayedAnimation[] => (doc.animations ?? []).map((animation) => playedAnimation(doc, animation, inside, carry));

export type { Carry, PlayedAnimation };
export { generatedTrack, playedAnimation, playedAnimations };
