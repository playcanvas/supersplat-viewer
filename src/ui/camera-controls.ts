import type { ViewerHandle } from '../types';

const initCameraControls = (
    viewer: Pick<ViewerHandle, 'state' | 'events' | 'frameScene' | 'resetCamera' | 'toggleWalk' | 'setCamera'>,
    root: HTMLElement
) => {
    const { state, events } = viewer;
    const orbit = root.querySelector<HTMLButtonElement>('.sse-orbitCamera');
    const fly = root.querySelector<HTMLButtonElement>('.sse-flyCamera');
    const walk = root.querySelector<HTMLButtonElement>('.sse-fpsCamera');
    const reset = root.querySelector<HTMLButtonElement>('.sse-reset');
    const frame = root.querySelector<HTMLButtonElement>('.sse-frame');
    const select = root.querySelector<HTMLSelectElement>('.sse-cameraSelect');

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

    // the picker lists the listed cameras by name, showing the live one when it's listed
    const updateSelect = () => {
        const list = state.listedCameras;
        select.replaceChildren(
            ...list.map(({ index, name }) => {
                const option = document.createElement('option');
                option.value = String(index);
                option.textContent = name;
                return option;
            })
        );
        const live = list.findIndex(({ index }) => index === state.liveCamera);
        select.selectedIndex = live;
        select.classList.toggle('sse-hidden', !state.loaded || list.length === 0);
    };
    const onSelect = () => {
        viewer.setCamera(Number(select.value));
        // the keyboard goes back to the viewer
        select.blur();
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
    select.addEventListener('change', onSelect);
    const subscriptions = [
        events.on('listedCameras:changed', updateSelect),
        events.on('liveCamera:changed', updateSelect),
        events.on('loaded:changed', updateSelect),
        events.on('cameraMode:changed', update),
        events.on('walkAllowed:changed', update),
        events.on('cameraModes:changed', update),
        events.on('loaded:changed', update)
    ];
    update();
    updateSelect();

    return () => {
        for (const subscription of subscriptions) subscription.off();
        orbit.removeEventListener('click', onOrbit);
        fly.removeEventListener('click', onFly);
        walk.removeEventListener('click', onWalk);
        reset.removeEventListener('click', onReset);
        frame.removeEventListener('click', onFrame);
        select.removeEventListener('change', onSelect);
    };
};

export { initCameraControls };
