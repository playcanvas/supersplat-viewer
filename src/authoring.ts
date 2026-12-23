// The `/authoring` entry: what tools that edit a scene need from a viewer, beyond what a host
// page uses. The published page never loads it.

import type { Entity, Vec3 } from 'playcanvas';

import { generatedTrack, playedAnimation, playedAnimations } from './animation/generate-tracks';
import { loopTime, TrackCurve } from './animation/track-curve';
import { AUTHORING } from './authoring-key';
import type { CameraPose, Track } from './settings';
import type { SoundState } from './sounds';
import type { EditHidden, ViewerHandle } from './types';

type AuthoringMode = 'edit' | 'play';

type AuthoringMethods = {
    getViewPose(node?: number): CameraPose;
    setViewPose(pose: CameraPose, node?: number, transition?: boolean): void;
    setMode(mode: AuthoringMode): void;
    setEditView(position: ArrayLike<number>, target: ArrayLike<number>, fov: number, transition?: boolean): void;
    setEditReach(reach: number): void;
    releaseEditInput(): void;
    previewAnimation(index: number | null, time: number, through?: number | null): void;
    setViewThrough(camera: number | null): void;
    setEditLook(look: number | null): void;
    setPlayingEffects(effects: readonly number[] | null): void;
    setEditHidden(hidden: EditHidden): void;
    camera: Entity;
    nodeEntity(node: number | undefined): Entity;
    toWorld(node: number | undefined, point: ArrayLike<number>): Vec3;
    splatEntity(index: number): Entity | null;
    meshEntity(index: number): Entity | null;
    splatSequence(index: number): SplatSequence | null;
    pick(x: number, y: number): Promise<Vec3 | null>;
    // a sound's playback, for checks
    soundState(index: number): SoundState | null;
};

/** An animated splat sequence (a gsaf file), as a splat `time` track plays it. */
type SplatSequence = {
    /** Seconds; a `time` value wraps into it. */
    duration: number;
    /** Frames per second. */
    frameRate: number;
};

/** What an editor draws its widgets with: the viewer's own engine objects. */
type EditorScene = {
    /** The camera entity that renders the view, in both modes. */
    camera: Entity;
    /**
     * A node's entity, which places everything on the node; the scene's root for a node that
     * doesn't exist. The viewer updates it in place as the document's nodes change.
     */
    nodeEntity(node: number | undefined): Entity;
    /** A point from a node's space into world space. */
    toWorld(node: number | undefined, point: ArrayLike<number>): Vec3;
    /**
     * A splat element's entity (index into `elements.splat`), with its gsplat component, once its
     * splat has loaded; null before then. Its bounds are the component's `customAabb` through
     * the entity's world transform.
     */
    splatEntity(index: number): Entity | null;
    /**
     * A mesh element's entity (index into `elements.mesh`), drawing its glb under its node, once
     * the glb has loaded; null before then.
     */
    meshEntity(index: number): Entity | null;
};

const methods = (viewer: ViewerHandle): AuthoringMethods => {
    const found = (viewer as unknown as Record<symbol, AuthoringMethods | undefined>)[AUTHORING];
    if (!found) throw new Error('authoring: not a handle createViewer returned');
    return found;
};

/**
 * The view's current pose, to set a camera from what the user is looking at, while editing or
 * playing. Its look-at point is the one orbited.
 *
 * @param viewer - A loaded viewer.
 * @param node - A node to express the pose in its local space, as a camera on that node stores
 * it. World space without one.
 * @returns Position, look-at point and fov (degrees).
 */
const getViewPose = (viewer: ViewerHandle, node?: number): CameraPose => methods(viewer).getViewPose(node);

/**
 * Moves the view to a pose, orbiting from there where the current camera offers orbit. The
 * current camera stays current. For play mode; while editing, the tool places the view.
 *
 * @param viewer - A loaded viewer.
 * @param pose - Position, look-at point and fov (degrees).
 * @param options - `node`: the pose is in that node's local space (world space without one).
 * `transition`: ease there (default) rather than cut.
 */
const setViewPose = (viewer: ViewerHandle, pose: CameraPose, options: { node?: number; transition?: boolean } = {}) =>
    methods(viewer).setViewPose(pose, options.node, options.transition);

/**
 * Edit or play. Editing, the view orbits and flies under the mouse, keyboard and trackpad as the
 * visitor's does (the same speeds, smoothing and keys), free of the experience's cameras, limits
 * and collision, and the tool can place it with {@link setEditView}. Its modes are `orbit` and
 * `fly`, `state.cameraMode` as while playing: the tool writes it to switch, and the movement keys
 * in orbit switch to fly. The visitor's clicks, keys and pointer lock are off, every animation
 * stops with the document's values back, and no sound plays. The annotations' hotspots show, and selecting one shows its panel without moving the view;
 * the host hears of it through `selectedAnnotation:changed`. Playing starts the experience again as a visitor gets it: the start
 * camera, the start animations from 0, the controls. May be called before the scene loads.
 *
 * @param viewer - A viewer.
 * @param mode - 'edit' or 'play'.
 */
const setMode = (viewer: ViewerHandle, mode: AuthoringMode) => methods(viewer).setMode(mode);

/**
 * Places the view while editing, keeping its mode; given before the scene loads or while playing,
 * it's where editing starts. Editing otherwise comes back to the view as it was left.
 *
 * @param viewer - A viewer.
 * @param position - The eye, world space.
 * @param target - The point looked at, and orbited, world space.
 * @param fov - Field of view, degrees.
 * @param transition - Glide there, as focusing on something does, rather than cut.
 */
const setEditView = (
    viewer: ViewerHandle,
    position: ArrayLike<number>,
    target: ArrayLike<number>,
    fov: number,
    transition = false
) => methods(viewer).setEditView(position, target, fov, transition);

/**
 * Keeps a radius about the scene's center inside the editing view's clipping planes, so the tool's
 * widgets around the scene are drawn. The scene's own radius when smaller.
 *
 * @param viewer - A viewer.
 * @param reach - The radius, world units.
 */
const setEditReach = (viewer: ViewerHandle, reach: number) => methods(viewer).setEditReach(reach);

/**
 * Lets go of the press moving the editing view, for a tool whose widget (a gizmo's handle) takes
 * a press the view's controls have already seen. A press whose `pointerdown` a widget's listener
 * prevented before theirs never reaches them.
 *
 * @param viewer - A viewer.
 */
const releaseEditInput = (viewer: ViewerHandle) => methods(viewer).releaseEditInput();

/**
 * Shows an animation at a time while editing, for a tool's timeline: every value it writes (splat
 * visibility and sequence times, node transforms, the sky, the fog, camera fades and fields of
 * view), at that time on its clock, whatever else would own them. The tool places the view, and
 * can sample a camera's node with {@link sampleTrack}. A camera's fade shows only while the tool
 * looks through that camera (`through`), so the view isn't blacked out while it looks around.
 * Null shows the document's values again, as does an edit to the animations (preview again after
 * one) and playing. Ignored while playing.
 *
 * @param viewer - A viewer.
 * @param animation - Index into `animations`, or null.
 * @param time - Seconds on the animation's clock, held within its duration.
 * @param through - The camera the tool's view looks through, whose fade the frame shows, or null.
 */
const previewAnimation = (viewer: ViewerHandle, animation: number | null, time: number, through: number | null = null) =>
    methods(viewer).previewAnimation(animation, time, through);

/**
 * Says which camera the tool's view looks through while editing, whose look (tone mapping and post
 * effects) and fade the frame shows; null for none, when the frame shows the start camera's look
 * and no fade. An animation previewed through a camera ({@link previewAnimation}) shows that
 * camera's instead.
 *
 * @param viewer - A viewer.
 * @param camera - An index into `elements.camera`, or null.
 */
const setViewThrough = (viewer: ViewerHandle, camera: number | null) => methods(viewer).setViewThrough(camera);

/**
 * Says which look (tone mapping and post effects) the frame shows while editing, in place of the
 * camera's ({@link setViewThrough}), so a tool editing a look sees it as it goes; null for the
 * camera's. Ignored while playing.
 *
 * @param viewer - A viewer.
 * @param look - An index into `looks`, or null.
 */
const setEditLook = (viewer: ViewerHandle, look: number | null) => methods(viewer).setEditLook(look);

/**
 * Says which effects play while editing: those that move over time (a wind) and aren't listed rest,
 * their gaussians in their own places, so the view isn't redrawn every frame for them. Null lets
 * every effect play. Effects that don't move over time (a hide) always show. Play mode plays them
 * all, whatever the list.
 *
 * @param viewer - A viewer.
 * @param effects - Indices into `elements.effect`, or null for all of them.
 */
const setPlayingEffects = (viewer: ViewerHandle, effects: readonly number[] | null) =>
    methods(viewer).setPlayingEffects(effects);

/**
 * Hides what a tool's own view of the scene leaves out while editing: nodes, with everything under
 * them (splats, annotations' hotspots), every splat, or every annotation. Playing shows them all.
 *
 * @param viewer - A viewer.
 * @param hidden - Indices into the document's `nodes`, and whether splats and annotations hide.
 */
const setEditHidden = (viewer: ViewerHandle, hidden: EditHidden) => methods(viewer).setEditHidden(hidden);

/**
 * The viewer's engine objects an editor draws its widgets with.
 *
 * @param viewer - A viewer.
 * @returns The camera entity, node entities, a node-to-world transform, and splat and mesh entities.
 */
const getEditorScene = (viewer: ViewerHandle): EditorScene => {
    const { camera, nodeEntity, toWorld, splatEntity, meshEntity } = methods(viewer);
    return { camera, nodeEntity, toWorld, splatEntity, meshEntity };
};

/**
 * A splat element's animated sequence, for a tool laying out its `time` track: its length and
 * frame rate, once loaded, when it has more than one frame. Given whether or not this device
 * plays sequences (WebGL shows the first frame).
 *
 * @param viewer - A viewer.
 * @param splat - Index into `elements.splat`.
 * @returns The sequence, or null for a splat that isn't one or hasn't loaded.
 */
const getSplatSequence = (viewer: ViewerHandle, splat: number): SplatSequence | null =>
    methods(viewer).splatSequence(splat);

/**
 * The point of the scene's splats under a point of the view, found as the visitor's double-click
 * finds it: where the splats in front add up to half opacity, so faint haze doesn't count.
 *
 * @param viewer - A loaded viewer.
 * @param x - 0 to 1 across the view.
 * @param y - 0 to 1 down the view.
 * @returns The point, world space, or null where there are no splats (or before the scene loads).
 */
const pick = (viewer: ViewerHandle, x: number, y: number): Promise<Vec3 | null> => methods(viewer).pick(x, y);

/**
 * A track's values at times on its own clock, as the viewer plays them: for drawing an animated
 * camera's path.
 *
 * @param track - The track.
 * @param times - Seconds, each mapped by the track's loop mode into its duration.
 * @returns For each time, each value the track writes by name.
 */
const sampleTrack = (track: Track, times: readonly number[]): Record<string, number[]>[] => {
    const curve = new TrackCurve(track);
    const result: number[] = [];
    return times.map((time) => {
        curve.evaluate(time, result);
        const values: Record<string, number[]> = {};
        let offset = 0;
        curve.names.forEach((name, i) => {
            values[name] = result.slice(offset, offset + curve.sizes[i]);
            offset += curve.sizes[i];
        });
        return values;
    });
};

export type { PlayedAnimation } from './animation/generate-tracks';
export type { AuthoringMode, EditHidden, EditorScene, SplatSequence };
export {
    generatedTrack,
    getEditorScene,
    getSplatSequence,
    getViewPose,
    loopTime,
    pick,
    playedAnimation,
    playedAnimations,
    previewAnimation,
    releaseEditInput,
    sampleTrack,
    setEditReach,
    setEditView,
    setMode,
    setEditHidden,
    setEditLook,
    setPlayingEffects,
    setViewPose,
    setViewThrough
};
