import type { ViewerHandle } from '../types';

const initCameraControls = (
    viewer: Pick<ViewerHandle, 'state' | 'events' | 'frameScene' | 'resetCamera' | 'toggleWalk'>,
    root: HTMLElement
) => {
    const { state, events } = viewer;
    const orbit = root.querySelector<HTMLButtonElement>('.sse-orbitCamera');
    const fly = root.querySelector<HTMLButtonElement>('.sse-flyCamera');
    const walk = root.querySelector<HTMLButtonElement>('.sse-fpsCamera');
    const reset = root.querySelector<HTMLButtonElement>('.sse-reset');
    const frame = root.querySelector<HTMLButtonElement>('.sse-frame');

    const update = () => {
        orbit.classList.toggle('sse-active', state.cameraMode === 'orbit');
        fly.classList.toggle('sse-active', state.cameraMode === 'fly');
        walk.classList.toggle('sse-active', state.cameraMode === 'walk');
        // the modes the current camera offers
        const offered = state.cameraModes;
        const showWalk = state.walkAllowed && offered.includes('walk');
        orbit.classList.toggle('sse-hidden', !offered.includes('orbit'));
        fly.classList.toggle('sse-hidden', !offered.includes('fly'));
        walk.classList.toggle('sse-hidden', !showWalk);
        fly.classList.toggle('sse-middle', showWalk);
        fly.classList.toggle('sse-right', !showWalk);
        for (const button of [orbit, fly, walk, reset, frame]) {
            button.disabled = !state.loaded;
        }
    };

    const onOrbit = () => {
        state.cameraMode = 'orbit';
    };
    const onFly = () => {
        state.cameraMode = 'fly';
    };
    const onWalk = () => viewer.toggleWalk();
    const onReset = () => viewer.resetCamera();
    const onFrame = () => viewer.frameScene();

    orbit.addEventListener('click', onOrbit);
    fly.addEventListener('click', onFly);
    walk.addEventListener('click', onWalk);
    reset.addEventListener('click', onReset);
    frame.addEventListener('click', onFrame);
    const subscriptions = [
        events.on('cameraMode:changed', update),
        events.on('walkAllowed:changed', update),
        events.on('cameraModes:changed', update),
        events.on('loaded:changed', update)
    ];
    update();

    return () => {
        for (const subscription of subscriptions) subscription.off();
        orbit.removeEventListener('click', onOrbit);
        fly.removeEventListener('click', onFly);
        walk.removeEventListener('click', onWalk);
        reset.removeEventListener('click', onReset);
        frame.removeEventListener('click', onFrame);
    };
};

export { initCameraControls };
