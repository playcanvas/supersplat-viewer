import { version as engineVersion } from 'playcanvas';
import type { Entity, EventHandler } from 'playcanvas';

import { version as appVersion } from '../package.json';

import type { Picker } from './picker';
import { QUALITY_LEVELS } from './quality';
import { Tooltip } from './tooltip';
import type { Global, ViewerHandle } from './types';
import { initAnnotationControls } from './ui/annotation-controls';
import { Annotations } from './ui/annotations';
import { initCameraControls } from './ui/camera-controls';
import { initControlsHint, readControlsOpen, writeControlsOpen } from './ui/controls-hint';
import { initFullscreenControls } from './ui/fullscreen-controls';
import { initJoystick } from './ui/joystick';
import { initPlayback } from './ui/playback';
import { initVrPrompt } from './ui/vr-prompt';
import { initXrControls } from './ui/xr-controls';
import { initXrHint } from './ui/xr-hint';
import { visionPro } from './xr';

// show the poster image over the hidden canvas, blurry at first and sharpening as loading
// progresses, until the first frame renders
const initPoster = (root: HTMLElement, image: HTMLImageElement, events: EventHandler) => {
    const poster = root.querySelector<HTMLElement>('.sse-poster');

    poster.style.setProperty('--poster-url', `url(${image.src})`);
    poster.style.display = 'block';
    poster.style.filter = 'blur(40px)';
    // the canvas inherits this from the root
    root.style.setProperty('--canvas-opacity', '0');

    events.on('loaded:changed', () => {
        poster.style.display = 'none';
        root.style.setProperty('--canvas-opacity', '1');
    });

    const blur = (progress: number) => {
        poster.style.filter = `blur(${Math.floor((100 - progress) * 0.4)}px)`;
    };

    events.on('progress:changed', blur);
};

// the gpu the renderer runs on, as the browser names it: the WebGPU adapter's description,
// or WebGL's unmasked renderer string. Empty where the browser withholds it
const getGpuName = (device: unknown) => {
    const { gpuAdapter, unmaskedRenderer } = device as {
        gpuAdapter?: { info?: { description: string; vendor: string; architecture: string; device: string } };
        unmaskedRenderer?: string;
    };
    const info = gpuAdapter?.info;
    if (info) {
        return info.description || [info.vendor, info.architecture, info.device].filter(Boolean).join(' / ');
    }
    return unmaskedRenderer ?? '';
};

// Returns a function that removes the listeners added outside the ui subtree (window,
// document, screen) and cancels pending timers. Listeners on the subtree's own elements are
// released with the elements.
// `getPicker` returns the viewer's picker once the scene has loaded, for the annotation
// occlusion test; `getCameraProgress` how far the camera's current move has eased, 1 when there
// is none, for the annotation tooltip's timing
const initUI = (
    global: Global,
    viewer: ViewerHandle,
    getPicker: () => Picker | undefined,
    getCameraProgress: () => number,
    nodeEntity?: (index: number) => Entity
) => {
    const { root, localize } = global;
    const { events, state } = viewer;
    const disposers: (() => void)[] = [];
    const on = (name: string, callback: Parameters<EventHandler['on']>[1]) => {
        const subscription = events.on(name, callback);
        disposers.push(() => subscription.off());
    };

    // Acquire Elements
    const dom = [
        'ui',
        'sceneLayer',
        'controlsWrap',
        'annotationNav',
        'arMode',
        'vrMode',
        'enterFullscreen',
        'exitFullscreen',
        'info',
        'infoPanel',
        'infoClose',
        'rendererName',
        'gpuName',
        'engineVersionLabel',
        'buttonContainer',
        'play',
        'pause',
        'settings',
        'settingsPanel',
        'orbitCamera',
        'flyCamera',
        'fpsCamera',
        'qualityValue',
        'qualityTrack',
        'qualityRail',
        'qualityThumb',
        'performanceModeRow',
        'performanceModeCheck',
        'gamingControlsRow',
        'gamingControlsCheck',
        'gamingControlsOption',
        'controlsButton',
        'controlsHint',
        'controlsHintClose',
        'reset',
        'frame',
        'loadingWrap',
        'loadingText',
        'loadingBar',
        'showCollisionRow',
        'showCollisionCheck',
        'tooltip',
        'appVersionLabel'
    ].reduce((acc: Record<string, HTMLElement>, name) => {
        acc[name] = root.querySelector<HTMLElement>(`.sse-${name}`);
        return acc;
    }, {});

    // populate the info panel: versions, the renderer and the gpu it runs on
    dom.appVersionLabel.textContent = appVersion;
    dom.engineVersionLabel.textContent = engineVersion;
    dom.rendererName.textContent = global.renderer === 'webgpu' ? 'WebGPU' : 'WebGL 2';
    dom.gpuName.textContent = getGpuName(global.app.graphicsDevice);

    // Remove focus from buttons after click so keyboard input isn't captured by the UI. Only
    // focus inside the viewer: a host's onInfo may have just moved it to its own panel. A select
    // keeps it, as blurring one closes its list as it opens; it lets go once chosen from
    dom.ui.addEventListener('click', () => {
        const active = document.activeElement as HTMLElement | null;
        if (active && root.contains(active) && !(active instanceof HTMLSelectElement)) active.blur();
    });

    // Forward wheel events from UI overlays to the canvas so the camera zooms
    // instead of the page scrolling (e.g. annotation nav, tooltips), and from the
    // scene layer beside the ui (the annotation hotspots), which the ui does not contain.
    // The non-standard wheelDelta{X,Y} properties aren't part of WheelEventInit,
    // so they get dropped by `new WheelEvent(type, init)`. We re-attach them so
    // the trackpad-vs-mouse classifier in input-controller.ts behaves the same
    // whether the event originated on the canvas or was forwarded from the UI.
    const canvas = global.app.graphicsDevice.canvas as HTMLCanvasElement;
    const forwardWheel = (event: WheelEvent) => {
        event.preventDefault();
        const forwarded = new WheelEvent(event.type, event);
        const src = event as WheelEvent & {
            wheelDelta?: number;
            wheelDeltaX?: number;
            wheelDeltaY?: number;
        };
        for (const key of ['wheelDelta', 'wheelDeltaX', 'wheelDeltaY'] as const) {
            if (typeof src[key] === 'number') {
                Object.defineProperty(forwarded, key, { value: src[key], configurable: true });
            }
        }
        canvas.dispatchEvent(forwarded);
    };
    // both are the canvas's siblings, so a forwarded event cannot bubble back into either
    for (const layer of [dom.ui, dom.sceneLayer]) {
        layer.addEventListener('wheel', forwardWheel, { passive: false });
    }

    // Handle loading progress updates
    const updateLoadingProgress = (progress: number) => {
        dom.loadingText.textContent = `${progress}%`;
        if (progress < 100) {
            dom.loadingBar.style.backgroundImage = `linear-gradient(90deg, var(--sse-accent) 0%, var(--sse-accent) ${progress}%, var(--sse-loading-track) ${progress}%, var(--sse-loading-track) 100%)`;
        } else {
            dom.loadingBar.style.backgroundImage =
                'linear-gradient(90deg, var(--sse-accent) 0%, var(--sse-accent) 100%)';
        }
    };
    on('progress:changed', updateLoadingProgress);
    updateLoadingProgress(state.progress);

    // Hide loading bar once loaded
    on('loaded:changed', () => {
        dom.loadingWrap.classList.add('sse-hidden');
    });

    // The Quality slider: a stop per position, the ones the device cannot hold disabled. A press
    // or drag on the track moves the thumb to the nearest available stop
    const qualityStops = Array.from(dom.qualityRail.querySelectorAll<HTMLElement>('.sse-qualityStop'));
    const stopLeft = (index: number) => `${(index / (QUALITY_LEVELS.length - 1)) * 100}%`;
    qualityStops.forEach((stop, i) => {
        stop.style.left = stopLeft(i);
    });

    const pickQuality = (event: PointerEvent) => {
        const rail = dom.qualityRail.getBoundingClientRect();
        const t = rail.width > 0 ? Math.min(1, Math.max(0, (event.clientX - rail.left) / rail.width)) : 0;
        const at = t * (QUALITY_LEVELS.length - 1);
        // the nearest available stop to the pointer
        const nearest = state.qualityAvailable
            .map((level) => ({ level, distance: Math.abs(QUALITY_LEVELS.indexOf(level) - at) }))
            .sort((a, b) => a.distance - b.distance)[0];
        if (nearest && nearest.level !== state.quality) state.quality = nearest.level;
    };
    dom.qualityTrack.addEventListener('pointerdown', (event: PointerEvent) => {
        if (event.button !== 0) return;
        dom.qualityTrack.setPointerCapture(event.pointerId);
        pickQuality(event);
    });
    dom.qualityTrack.addEventListener('pointermove', (event: PointerEvent) => {
        if (dom.qualityTrack.hasPointerCapture(event.pointerId)) pickQuality(event);
    });

    const updateQuality = () => {
        dom.qualityThumb.style.left = stopLeft(QUALITY_LEVELS.indexOf(state.quality));
        const budget = global.quality.levels().find((entry) => entry.level === state.quality)?.budget;
        dom.qualityValue.textContent = `${localize(`settings.quality-${state.quality}`)}${budget == null ? '' : ` · ${budget}M`}`;
        qualityStops.forEach((stop, i) => {
            stop.classList.toggle('sse-disabled', !state.qualityAvailable.includes(QUALITY_LEVELS[i]));
        });
    };
    on('quality:changed', updateQuality);
    on('qualityAvailable:changed', updateQuality);
    updateQuality();

    // Performance Mode, the stochastic renderer's toggle, where it can switch the renderer: the
    // device offers it and the stochastic flag does not force the renderer
    dom.performanceModeRow.classList.toggle('sse-hidden', !global.quality.switchable);
    dom.performanceModeRow.addEventListener('click', () => {
        state.performanceMode = !state.performanceMode;
    });

    const updatePerformanceMode = () => {
        dom.performanceModeCheck.classList.toggle('sse-active', state.performanceMode);
    };
    on('performanceMode:changed', updatePerformanceMode);
    updatePerformanceMode();

    // Gaming mode toggle (settings row visible on mobile only)
    dom.gamingControlsRow.addEventListener('click', () => {
        state.gamingControls = !state.gamingControls;
    });

    const updateGamingSettingsVisibility = () => {
        const isDesktop = state.inputMode === 'desktop';
        dom.gamingControlsRow.classList.toggle('sse-hidden', isDesktop);
    };
    on('inputMode:changed', updateGamingSettingsVisibility);
    updateGamingSettingsVisibility();

    const updateGamingControls = () => {
        dom.gamingControlsCheck.classList.toggle('sse-active', state.gamingControls);
    };

    on('gamingControls:changed', updateGamingControls);
    updateGamingControls();

    // The settings, controls and info buttons are toggles: each shows active while its panel is
    // open. Every open and close goes through these so the two cannot disagree. A host's onInfo
    // replaces the info panel, so then the info button is a plain button; onInfo false removes it.
    const isVisible = (panel: HTMLElement) => !panel.classList.contains('sse-hidden');

    // The controls panel and the settings panel share the space above the toolbar, and the last
    // one opened takes it: opening either closes the other, and closing it leaves the space empty.
    // The controls panel's open state persists as the user's own choice, from its button, its close
    // button and H, and it shows once the scene has loaded. Settings closing it is not such a
    // choice, so that is not persisted, and after a reload the panel shows again as before.
    let controlsOpen = readControlsOpen();

    const applyControls = () => {
        const visible = controlsOpen && state.loaded;
        dom.controlsHint.classList.toggle('sse-hidden', !visible);
        dom.controlsButton.classList.toggle('sse-active', visible);
    };

    const showSettings = (visible: boolean) => {
        dom.settingsPanel.classList.toggle('sse-hidden', !visible);
        dom.settings.classList.toggle('sse-active', visible);
        if (visible) controlsOpen = false;
        applyControls();
    };

    // the panel fills itself: the current camera mode's controls, or the global keyboard shortcuts
    const controlsHint = initControlsHint(viewer, root, localize);
    disposers.push(controlsHint.destroy);

    // the toolbar button toggles what it shows, so opening the panel from under settings
    // closes settings rather than leaving the panel open and unseen. It opens on the camera page
    // unless Shift+H asked for the global page
    const showControls = (open: boolean, page: 'camera' | 'global' = 'camera') => {
        controlsOpen = open;
        writeControlsOpen(open);
        if (open) {
            controlsHint.setPage(page);
            showSettings(false);
        }
        applyControls();
    };

    on('loaded:changed', applyControls);
    applyControls();

    // clicks rather than input events, so they restart the fade timer themselves
    const toggleControls = () => showControls(!isVisible(dom.controlsHint));

    // Shift+H: the global page, opening the panel on it when closed, and back again when open
    const toggleGlobal = () => {
        if (!isVisible(dom.controlsHint)) {
            showControls(true, 'global');
        } else {
            controlsHint.setPage(controlsHint.page() === 'global' ? 'camera' : 'global');
        }
    };

    dom.controlsButton.addEventListener('click', () => {
        toggleControls();
        showUI();
    });
    dom.controlsHintClose.addEventListener('click', () => {
        showControls(false);
        showUI();
    });

    const showInfo = (visible: boolean) => {
        dom.infoPanel.classList.toggle('sse-hidden', !visible);
        dom.info.classList.toggle('sse-active', visible);
    };

    // these close a panel without an input event, so they restart the fade timer themselves
    const { onInfo } = global.config;
    dom.info.classList.toggle('sse-hidden', onInfo === false);
    dom.info.addEventListener('click', () => {
        if (onInfo) {
            onInfo();
        } else {
            showInfo(!isVisible(dom.infoPanel));
        }
        showUI();
    });

    // the panel covers the viewer, so this is also how a second click on the button closes it
    dom.infoPanel.addEventListener('pointerdown', () => {
        showInfo(false);
        showUI();
    });

    dom.infoClose.addEventListener('click', () => {
        showInfo(false);
        showUI();
    });

    on('inputEvent', (event) => {
        if (event === 'toggleHelp') {
            toggleGlobal();
        } else if (event === 'toggleControls') {
            toggleControls();
        } else if (event === 'cancel') {
            // close info panel on cancel
            showInfo(false);
            showSettings(false);
        } else if (event === 'interrupt') {
            showSettings(false);
        }
    });

    // after 3 seconds of inactivity the controls dim, then hide 2.5 seconds later
    on('controlsHidden:changed', (value) => {
        dom.controlsWrap.classList.toggle('sse-faded-out', value);
        dom.controlsWrap.classList.toggle('sse-faded-in', !value);
    });

    // show the ui and start a timer to hide it again
    let uiTimeout: ReturnType<typeof setTimeout> | null = null;

    // the controls dim for a moment before hiding, both when idle and when the mouse is
    // captured, so they are seen to be going rather than vanishing at once
    let dimTimeout: ReturnType<typeof setTimeout> | null = null;

    // the pointer is over the controls: hold them up, and restart the timer on leaving
    let hovering = false;

    disposers.push(() => {
        if (uiTimeout) {
            clearTimeout(uiTimeout);
            uiTimeout = null;
        }
        if (dimTimeout) {
            clearTimeout(dimTimeout);
            dimTimeout = null;
        }
    });

    const isPointerCapturedMode = () =>
        state.inputMode === 'desktop' &&
        state.gamingControls &&
        (state.cameraMode === 'walk' || state.cameraMode === 'fly');

    const setDimmed = (dimmed: boolean) => {
        dom.controlsWrap.classList.toggle('sse-dimmed', dimmed);
        dom.annotationNav.classList.toggle('sse-dimmed', dimmed);
    };

    const clearDim = () => {
        if (dimTimeout) {
            clearTimeout(dimTimeout);
            dimTimeout = null;
        }
        setDimmed(false);
    };

    const hideUI = () => {
        if (uiTimeout) {
            clearTimeout(uiTimeout);
            uiTimeout = null;
        }
        clearDim();
        hovering = false;
        showInfo(false);
        showSettings(false);
        state.controlsHidden = true;
    };

    // controlsHidden stays false while dimmed, so a host reading it sees dimmed controls as
    // shown; it turns true only once they are gone
    const dimThenHide = () => {
        clearDim();
        setDimmed(true);
        dimTimeout = setTimeout(hideUI, 2500);
    };

    // entering capture: the controls stay, dimmed, then hide
    const dimUI = () => {
        if (uiTimeout) {
            clearTimeout(uiTimeout);
            uiTimeout = null;
        }
        showInfo(false);
        showSettings(false);
        state.controlsHidden = false;
        dimThenHide();
    };

    const showUI = () => {
        if (isPointerCapturedMode()) {
            // input while captured (mouse look fires it constantly) does not bring the controls
            // back or cut the dim short; it only closes a panel a shortcut may have opened
            if (dimTimeout) {
                showInfo(false);
                showSettings(false);
            } else {
                hideUI();
            }
            return;
        }
        if (uiTimeout) {
            clearTimeout(uiTimeout);
        }
        clearDim();
        state.controlsHidden = false;
        uiTimeout = setTimeout(() => {
            uiTimeout = null;
            // the controls stay while a panel is open or the pointer is over them; closing the
            // panel or leaving restarts this timer
            if (hovering || isVisible(dom.settingsPanel) || isVisible(dom.infoPanel) || isVisible(dom.controlsHint)) {
                return;
            }
            if (state.selectedAnnotation === null || !state.showAnnotations) {
                dimThenHide();
            }
        }, 3000);
    };

    // entering also restores dimmed controls to full
    dom.controlsWrap.addEventListener('pointerenter', () => {
        hovering = true;
        showUI();
    });
    dom.controlsWrap.addEventListener('pointerleave', () => {
        hovering = false;
        showUI();
    });

    // Show controls once loaded
    on('loaded:changed', () => {
        dom.controlsWrap.classList.remove('sse-hidden');
        showUI();
    });

    on('inputEvent', showUI);

    // dim on entering capture, show on leaving it; any other mode change just shows the controls
    let wasCaptured = false;
    const updateCapturedUI = () => {
        const captured = isPointerCapturedMode();
        if (captured && !wasCaptured) {
            dimUI();
        } else if (!captured) {
            clearDim();
            showUI();
        }
        wasCaptured = captured;
    };

    on('cameraMode:changed', updateCapturedUI);
    on('inputMode:changed', updateCapturedUI);
    on('gamingControls:changed', updateCapturedUI);

    // Keep controls visible while the selected annotation's panel is shown.
    on('selectedAnnotation:changed', showUI);

    disposers.push(initPlayback(viewer, root, showUI));
    disposers.push(initCameraControls(viewer, root));
    disposers.push(initFullscreenControls(viewer, root));
    disposers.push(initXrControls(viewer, root));
    if (visionPro) {
        disposers.push(initXrHint(viewer, root));
    }
    if (global.config.vr) {
        disposers.push(initVrPrompt(viewer, root, localize));
    }

    // Collision overlay: a settings row, shown only when the scene ships an overlay (the
    // controls panel's global page follows it too)
    on('hasCollisionOverlay:changed', (value: boolean) => {
        dom.showCollisionRow.classList.toggle('sse-hidden', !value);
    });

    dom.showCollisionRow.addEventListener('click', () => {
        state.collisionOverlayEnabled = !state.collisionOverlayEnabled;
    });

    on('collisionOverlayEnabled:changed', (value: boolean) => {
        dom.showCollisionCheck.classList.toggle('sse-active', value);
    });

    dom.settings.addEventListener('click', () => {
        showSettings(!isVisible(dom.settingsPanel));
        showUI();
    });

    // Initialize touch joystick for fly mode
    disposers.push(initJoystick(viewer, root));

    disposers.push(initAnnotationControls(viewer, root));
    // the hotspots, made anew when the document's annotations change
    let annotations: Annotations | null = null;
    const showAnnotations = () => {
        // each covered or not as it was, until tested again
        const occluded = annotations?.occluded();
        annotations?.destroy();
        annotations =
            viewer.annotations.length > 0
                ? new Annotations(
                      viewer,
                      root,
                      global.camera,
                      getPicker,
                      getCameraProgress,
                      nodeEntity,
                      global.config.annotationContent,
                      occluded
                  )
                : null;
    };
    showAnnotations();
    on('annotations:changed', showAnnotations);
    disposers.push(() => annotations?.destroy());

    // tooltips
    const tooltip = new Tooltip(dom.tooltip);
    disposers.push(tooltip.destroy);

    tooltip.register(dom.play, localize('tooltip.play'), 'top');
    tooltip.register(dom.pause, localize('tooltip.pause'), 'top');
    tooltip.register(dom.orbitCamera, localize('tooltip.orbit-camera'), 'top');
    tooltip.register(dom.flyCamera, localize('tooltip.fly-camera'), 'top');
    tooltip.register(dom.fpsCamera, localize('tooltip.walk-mode'), 'top');
    tooltip.register(dom.reset, localize('tooltip.reset-camera'), 'bottom');
    tooltip.register(dom.frame, localize('tooltip.frame-scene'), 'bottom');
    tooltip.register(dom.settings, localize('tooltip.settings'), 'top');
    tooltip.register(dom.info, localize('tooltip.help'), 'top');
    tooltip.register(dom.controlsButton, localize('tooltip.controls'), 'top');
    tooltip.register(dom.arMode, localize('tooltip.enter-ar'), 'top');
    tooltip.register(dom.vrMode, localize('tooltip.enter-vr'), 'top');
    tooltip.register(dom.enterFullscreen, localize('tooltip.fullscreen'), 'top');
    tooltip.register(dom.exitFullscreen, localize('tooltip.fullscreen'), 'top');

    return () => {
        for (const dispose of disposers) {
            dispose();
        }
    };
};

export { initPoster, initUI };
