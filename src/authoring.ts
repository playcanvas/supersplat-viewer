// The `/authoring` entry: what tools that edit a scene need from a viewer, beyond what a host
// page uses. The published page never loads it.

import { AUTHORING } from './authoring-key';
import type { CameraPose } from './settings';
import type { ViewerHandle } from './types';

type AuthoringMethods = {
    getViewPose(node?: number): CameraPose;
    setViewPose(pose: CameraPose, node?: number, transition?: boolean): void;
};

const methods = (viewer: ViewerHandle): AuthoringMethods => {
    const found = (viewer as unknown as Record<symbol, AuthoringMethods | undefined>)[AUTHORING];
    if (!found) throw new Error('authoring: not a handle createViewer returned');
    return found;
};

/**
 * The view's current pose, to set a camera from what the user is looking at.
 *
 * @param viewer - A loaded viewer.
 * @param node - A node to express the pose in its local space, as a camera on that node stores
 * it. World space without one.
 * @returns Position, look-at point and fov (degrees).
 */
const getViewPose = (viewer: ViewerHandle, node?: number): CameraPose => methods(viewer).getViewPose(node);

/**
 * Moves the view to a pose, orbiting from there where the current camera offers orbit. The
 * current camera stays current.
 *
 * @param viewer - A loaded viewer.
 * @param pose - Position, look-at point and fov (degrees).
 * @param options - `node`: the pose is in that node's local space (world space without one).
 * `transition`: ease there (default) rather than cut.
 */
const setViewPose = (viewer: ViewerHandle, pose: CameraPose, options: { node?: number; transition?: boolean } = {}) =>
    methods(viewer).setViewPose(pose, options.node, options.transition);

export { getViewPose, setViewPose };
