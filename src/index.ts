import {
    Asset,
    Color,
    createGraphicsDevice,
    Entity,
    EventHandler,
    Keyboard,
    Mouse,
    platform,
    TouchDevice,
    revision as engineRevision,
    version as engineVersion
} from 'playcanvas';
import type { TextureHandler, AppBase } from 'playcanvas';

import { App } from './app';
import { AUTHORING } from './authoring-key';
import { MeshCollision, loadVoxelCollision } from './collision';
import type { Collision } from './collision';
import { observe } from './core/observe';
import { loadGsaf } from './gsaf/gsaf-player';
import { initLocalization } from './localization';
import type { CreateViewerOptions } from './options';
import { persistPreferences, readPreferences } from './preferences';
import { canvasPixelRatio, Quality, resolutionScaleFor } from './quality';
import { assetBase, createAssetResolver, gsplatFileName } from './scene/assets';
import { elementName, importSettings } from './settings';
import type { CameraPose, GsplatAsset, MigrationInputs } from './settings';
import type { Config, EditHidden, Global, State, ViewerHandle } from './types';
import { initPoster, initUI } from './ui';
import uiHtml from './ui.html';
import { Viewer } from './viewer';
import type { SplatLoad, SplatLoader } from './viewer';
import { registerZstdDecoder } from './zstd-decoder';
import { version as appVersion } from '../package.json';

// The filename's extension selects the gsplat parser, so a url with no usable name (a data:
// uri) needs the config to name its content instead; falsy (an empty name) falls back to the
// url-derived name.
const contentName = (contentUrl: string, contentFilename?: string | null) =>
    contentFilename || new URL(contentUrl, location.href).pathname.split('/').pop();

// Whether a prefetched response for this content is worth starting. The engine's octree and lcc2
// parsers fetch lod-meta.json and .lcc2 files themselves and ignore `asset.file.contents`, so
// prefetching them downloads the metadata twice — a quarter of a megabyte on a real scene,
// served with no cache-control header, so the second request is not a cache hit. The spz parser
// takes `asset.file.contents` only as an ArrayBuffer, not the prefetched response, so it fetches
// its file itself too, which keeps the download progress (`loadGsplat` reads a response the
// caller passes to an ArrayBuffer). Every other splat parser consumes the prefetched response, so they keep
// the head start. `src/index.html` applies the same rule when it starts its own prefetch, and
// docs/streaming-progress.md covers the engine fix that would let the octree path reuse the
// response instead of opting out of it.
const isPrefetchable = (contentUrl: string, contentFilename?: string | null) => {
    const name = contentName(contentUrl, contentFilename)?.toLowerCase();
    return name !== 'lod-meta.json' && !name?.endsWith('.lcc2') && !name?.endsWith('.spz');
};

// gsaf is an animated splat sequence, which the viewer decodes and plays itself rather than
// through an engine parser
const isGsaf = (contentUrl: string, contentFilename?: string | null) =>
    contentName(contentUrl, contentFilename)?.toLowerCase().endsWith('.gsaf');

// A splat file to load: its url, the name whose extension picks the engine's parser, and a fetch
// already in flight
type GsplatSource = {
    url: string;
    filename: string;
    contents?: Promise<Response>;
};

const loadGsplatAsset = async (
    app: AppBase,
    source: GsplatSource,
    progressCallback: (progress: number) => void,
    cancelled: () => boolean
) => {
    const { contents, url: contentUrl, filename } = source;
    const name = filename.toLowerCase();
    const data = name === 'meta.json' ? await (await contents).json() : undefined;
    // The spz parser reads `asset.file.contents` only as an ArrayBuffer, so a fetch the caller
    // started is read to one here (the viewer starts none for spz, see `isPrefetchable`)
    const c = (name.endsWith('.spz') && contents
        ? await (await contents).arrayBuffer()
        : contents) as unknown as ArrayBuffer;

    // Reading that metadata or those bytes spans a network round trip, so a destroy can land in
    // the middle of it. `app.destroy()` nulls the asset registry, so registering the asset now
    // would throw from the engine's internals; reject instead, which the viewer's load chains
    // expect.
    if (cancelled()) {
        throw new Error('loadGsplat: the viewer was destroyed while loading');
    }

    const asset = new Asset(filename, 'gsplat', { url: contentUrl, filename, contents: c }, data);

    return new Promise<Asset>((resolve, reject) => {
        asset.on('load', () => resolve(asset));

        let watermark = 0;
        asset.on('progress', (received, length) => {
            const progress = Math.min(1, received / length) * 100;
            if (progress > watermark) {
                watermark = progress;
                progressCallback(Math.trunc(watermark));
            }
        });

        asset.on('error', (err) => {
            console.log(err);
            reject(err);
        });

        app.assets.add(asset);
        app.assets.load(asset);
    });
};

// An entity showing a loaded splat asset; several can show one asset
const createGsplatEntity = (app: AppBase, asset: Asset, filename: string) => {
    const name = filename.toLowerCase();
    // always name the app: the engine's default is the most recently created one, which is
    // another viewer's when two share a page
    const entity = new Entity('gsplat', app);
    // LCC2 scenes are stored +Z up, spz files +Y up, the other formats -Y up
    if (name.endsWith('.lcc2')) {
        entity.setLocalEulerAngles(270, 0, 0);
    } else if (!name.endsWith('.spz')) {
        entity.setLocalEulerAngles(0, 0, 180);
    }
    entity.addComponent('gsplat', {
        unified: true,
        asset
    });
    app.root.addChild(entity);
    return entity;
};

const createApp = async (canvas: HTMLCanvasElement, config: Config) => {
    const useWebGPU = config.renderer === 'webgpu';

    // Create the graphics device. The engine auto-appends WebGL2/null fallbacks
    // when WebGPU isn't supported. Request xrCompatible so the device — WebGPU
    // (via XRGPUBinding) or the WebGL fallback — is usable for AR/VR.
    const device = await createGraphicsDevice(canvas, {
        deviceTypes: useWebGPU ? ['webgpu'] : [],
        antialias: false,
        depth: true,
        stencil: false,
        xrCompatible: true,
        powerPreference: 'high-performance'
    });

    console.log(`Renderer: ${device.deviceType}`);

    // The engine may have fallen back from WebGPU to WebGL2; downstream code
    // (voxel overlay, XR, gsplat renderer selection) needs the *actual* renderer.
    const renderer: 'webgl' | 'webgpu' = device.deviceType === 'webgpu' ? 'webgpu' : 'webgl';

    // Set maxPixelRatio so the XR framebuffer scale factor is computed correctly.
    // Regular rendering bypasses maxPixelRatio via the custom initCanvas sizing.
    device.maxPixelRatio = window.devicePixelRatio;

    // Create the application
    const app = new App(canvas, {
        graphicsDevice: device,
        mouse: new Mouse(canvas),
        touch: new TouchDevice(canvas),
        keyboard: new Keyboard(window)
    });

    registerZstdDecoder(config.zstdDecoderUrl);

    // The per-splat centres the engine reads back for its cpu sort (12 bytes each, plus a gpu
    // readback per file) serve only that sort and non-unified rendering. On WebGPU the viewer
    // renders unified, and neither renderer sorts on the cpu (the engine's sorts on the gpu, the
    // stochastic renderer does not sort), so they are dead weight there. Read once per file at
    // load, so it has to be set before any asset loads; WebGL's cpu sort keeps them
    if (renderer === 'webgpu') {
        app.scene.gsplatCentersEnabled = false;
    }

    // enable anonymous CORS for image loading in safari (must be set before any
    // texture asset starts loading, otherwise the <img> is fetched without the
    // crossorigin attribute and WebGL rejects it with SecurityError)
    (app.loader.getHandler('texture') as TextureHandler).imgParser.crossOrigin = 'anonymous';

    // Create entity hierarchy
    const cameraRoot = new Entity('camera root', app);
    app.root.addChild(cameraRoot);

    const camera = new Entity('camera', app);
    cameraRoot.addChild(camera);

    const light = new Entity('light', app);
    light.setEulerAngles(35, 45, 0);
    light.addComponent('light', {
        color: new Color(1.0, 0.98, 0.957),
        intensity: 1
    });
    app.root.addChild(light);

    app.scene.ambientLight.set(0.51, 0.55, 0.65);

    return { app, camera, renderer };
};

// measure the canvas's css size. a hidden canvas (e.g. inside a display:none
// iframe) measures 0×0 — resizeCanvas skips those, keeping the current backing
// size until the resize observer reports a real layout
const measureCanvas = (canvas: HTMLCanvasElement) => ({
    width: canvas.clientWidth,
    height: canvas.clientHeight
});

// size the canvas backbuffer from a css size: scaled by the pixel ratio (capped to
// limit resolution on high-DPI devices) and the quality module's resolution scale (half at
// the Performance position on the sorted renderer). a zero css size (hidden canvas) is skipped — the canvas keeps
// its previous size, as a zero-sized swap chain is invalid in webgpu.
const resizeCanvas = (
    canvas: HTMLCanvasElement,
    cssSize: { width: number; height: number },
    resolutionScale: number
) => {
    if (!cssSize.width || !cssSize.height) return;

    const scale = canvasPixelRatio() * resolutionScale;
    const width = Math.ceil(cssSize.width * scale);
    const height = Math.ceil(cssSize.height * scale);
    if (width !== canvas.width || height !== canvas.height) {
        canvas.width = width;
        canvas.height = height;
    }
};

// initialize canvas size and resizing
const initCanvas = (global: Global) => {
    const { app, events, quality } = global;
    const { canvas } = app.graphicsDevice;

    // the canvas css size, kept current by the resize observer. measured directly at
    // startup so the first frames are sized before the observer's first delivery.
    const cssSize = measureCanvas(canvas);

    const apply = () => {
        // don't resize the canvas during XR - the XR system manages its own framebuffers
        // and resetting canvas dimensions can invalidate the XRWebGLLayer
        if (app.xr?.active) return;

        resizeCanvas(canvas, cssSize, quality.resolutionScale);
    };

    const resizeObserver = new ResizeObserver((entries: ResizeObserverEntry[]) => {
        const e = entries[0]?.contentBoxSize?.[0];
        // ignore hidden deliveries (0×0), keeping the last real size
        if (e && e.inlineSize && e.blockSize) {
            cssSize.width = e.inlineSize;
            cssSize.height = e.blockSize;
            app.renderNextFrame = true;
        }
    });
    resizeObserver.observe(canvas);

    events.on('quality:changed', () => {
        app.renderNextFrame = true;
    });

    // Resize canvas before render() so the swap chain texture is acquired at the correct size.
    app.on('framerender', apply);

    // Disable the engine's built-in canvas resize — we handle it via ResizeObserver
    (app as unknown as { _allowResize: boolean })._allowResize = false;
    apply();

    return () => resizeObserver.disconnect();
};

const createImage = (url: string) => {
    const img = new Image();
    img.src = url;
    return img;
};

// the options with every default applied
const resolveConfig = (options: CreateViewerOptions): Config => ({
    contentUrl: options.contentUrl,
    contentFilename: options.contentFilename,
    posterUrl: options.posterUrl,
    skyboxUrl: options.skyboxUrl,
    collisionUrl: options.collisionUrl,
    gsafDecoderUrl: options.gsafDecoderUrl,
    zstdDecoderUrl: options.zstdDecoderUrl,
    poster: options.poster ?? (options.posterUrl ? createImage(options.posterUrl) : undefined),
    contents:
        options.contents ??
        (options.contentUrl && isPrefetchable(options.contentUrl, options.contentFilename)
            ? fetch(options.contentUrl)
            : undefined),
    renderer: options.renderer ?? 'webgpu',
    ui: options.ui ?? true,
    reticle: options.reticle ?? false,
    noanim: options.noanim ?? false,
    nofx: options.nofx ?? false,
    hpr: options.hpr,
    ministats: options.ministats ?? false,
    colorize: options.colorize ?? false,
    fullload: options.fullload ?? false,
    vr: options.vr ?? false,
    aa: options.aa,
    stochastic: options.stochastic ?? false,
    // the direct source reads the engine's own splat files, not the container a gsaf sequence
    // plays through; the work buffer source reads whatever the engine copied
    splatSource:
        options.contentUrl && isGsaf(options.contentUrl, options.contentFilename)
            ? 'workbuffer'
            : (options.splatSource ?? 'direct'),
    // The stochastic renderer's temporal passes assume splats move only with the camera: an
    // animated sequence would ghost in the accumulation, and the occlusion cull, which forgets the
    // previous frame's depth only when a node goes away, would test a frame against the one before
    // it, which keeps its allocation. An explicit variant still overrides both
    variant:
        options.contentUrl && isGsaf(options.contentUrl, options.contentFilename)
            ? `taa:off,cull:off,${options.variant ?? ''}`
            : (options.variant ?? ''),
    budget: options.budget,
    framesInFlight: options.framesInFlight ?? 2,
    heatmap: options.heatmap ?? false,
    debug: options.debug ?? false,
    lang: options.lang,
    exposeGlobals: options.exposeGlobals ?? false,
    onInfo: options.onInfo
});

const createViewer = async (options: CreateViewerOptions): Promise<ViewerHandle> => {
    const { container } = options;
    const config = resolveConfig(options);

    // the instance root. The canvas and the ui markup are siblings under it, which scopes
    // everything the viewer looks up or attaches in the dom; the viewer owns it outright, so
    // nothing on the host's own element is read or written, and destroy() removes it whole
    const root = document.createElement('div');
    root.className = 'sse-viewer';
    if (config.ui) {
        root.innerHTML = uiHtml;
    } else {
        root.appendChild(document.createElement('canvas'));
    }

    container.appendChild(root);
    const canvas = root.querySelector('canvas');

    // create events
    const events = new EventHandler();

    // the poster covers the hidden canvas from the first moment, before the graphics device
    // exists. It is part of the ui, so a headless instance shows the canvas from the start and
    // its host covers the wait however it likes
    if (config.poster && config.ui) {
        initPoster(root, config.poster, events);
    }

    // resolve settings after showing the poster, including a fetch started by the document
    const settingsUrl = typeof options.settings === 'string' ? new URL(options.settings, location.href).href : null;
    const settingsJson = settingsUrl ? await (await fetch(settingsUrl)).json() : await options.settings;

    // v1 and v2 name no assets: the bootstrap's urls go into the migrated document, and they are
    // relative to the page, as they always were. A v3 document's are relative to its base
    const native = (settingsJson as { version?: unknown }).version === 3;
    const inputs: MigrationInputs = {
        contentUrl: config.contentUrl,
        contentFilename: config.contentFilename,
        skyboxUrl: config.skyboxUrl,
        collisionUrl: config.collisionUrl
    };
    const settings = importSettings(settingsJson, inputs);
    // inline v3 settings with no base can't have relative urls: nothing loads, and the host hears
    const resolveAsset = createAssetResolver(
        native ? assetBase(settingsUrl, settings.baseUrl, options.baseUrl) : location.href
    );
    try {
        resolveAsset.check(settings);
    } catch (err) {
        root.remove();
        throw err;
    }
    // a v2 document is migrated again once the splat loads: its bounds and a sequence's duration
    // complete the camera and animations the v2 viewer made up
    const remigrate = native
        ? null
        : (more: Pick<MigrationInputs, 'gsafDuration' | 'bounds'>) =>
              importSettings(settingsJson, { ...inputs, ...more });

    const preferences = readPreferences(platform.mobile);

    // size the canvas backbuffer before the graphics device is created, so the swap
    // chain and any backbuffer-sized resources start at the correct resolution instead
    // of being recreated on the first frame's resize. a hidden embed keeps the default
    // canvas size here; the resize observer sizes it on reveal. Whether the stochastic renderer
    // draws is only known once the device exists, so this guesses from the flag and the setting
    const stochastic = config.stochastic === 'off' ? false : config.stochastic !== false || preferences.performanceMode;
    resizeCanvas(canvas, measureCanvas(canvas), resolutionScaleFor(preferences.quality, stochastic));

    const { app, camera, renderer } = await createApp(canvas, config);

    // translate the markup and get this instance's string lookup, before the ui reads any
    const localize = initLocalization(config.lang, root);

    const state = observe<State>(events, {
        loaded: false,
        ...preferences,
        qualityAvailable: [],
        progress: 0,
        inputMode: platform.mobile ? 'touch' : 'desktop',
        cameraMode: 'orbit',
        cameraModes: ['orbit', 'fly', 'walk'],
        liveCamera: null,
        listedCameras: [],
        hasAnimation: false,
        hasSequence: false,
        timelineAnimation: null,
        timelineAnimations: [],
        animationDuration: 0,
        animationTime: 0,
        animationPaused: true,
        hasAR: false,
        hasVR: false,
        canStartAR: false,
        canStartVR: false,
        xrMode: null,
        hasCollision: false,
        hasCollisionOverlay: false,
        walkAllowed: false,
        collisionOverlayEnabled: false,
        isFullscreen: false,
        controlsHidden: false,
        selectedAnnotation: null,
        inputEnabled: true
    });

    // the budget, renderer and resolution decisions, from the Quality slider and the Performance
    // Mode setting and the device class
    const quality = new Quality(app, config, state, events, renderer);

    const global: Global = {
        app,
        settings,
        config,
        state,
        events,
        camera,
        renderer,
        root,
        container,
        localize,
        quality
    };

    const disposeCanvas = initCanvas(global);

    // start the application
    app.start();

    camera.addComponent('camera');

    // a load continuation can outlive a destroy, so anything that resumes after an await checks
    // this before touching the app
    let destroyed = false;

    // Splats load as the viewer asks, one element at a time: from startup and from live edits.
    // A file's engine asset is shared by every element showing it and released with the last; an
    // animated sequence (gsaf) is its own player per element. A fetch the page started for the
    // bootstrap's content url is reused, once, for the asset with that url
    // aborted by the viewer's destroy, which lets a gsaf load release its worker mid-wait
    const loading = new AbortController();
    let prefetch = config.contentUrl ? { url: new URL(config.contentUrl, location.href).href, contents: config.contents } : null;
    // A file's url to its loaded asset, keyed by the document's url and format so a lookup is
    // synchronous: an element that takes over another's file in one edit finds it still held
    const gsplatAssets = new Map<string, { asset: Promise<{ asset: Asset; filename: string }>; users: number }>();
    const resolveSource = async (gsplatAsset: GsplatAsset) => {
        const filename = gsplatFileName(gsplatAsset.url, gsplatAsset.format);
        const url = await resolveAsset.resolve(gsplatAsset.url);
        if (!filename) throw new Error(`splat format '${gsplatAsset.format}' is not supported by this viewer`);
        if (destroyed) throw new Error('loadSplat: the viewer was destroyed while loading');
        const contents = prefetch?.url === url ? prefetch.contents : undefined;
        if (contents) prefetch = null;
        return { url, filename, contents };
    };
    const loadSplat: SplatLoader = (gsplatAsset, onProgress) => {
        if (gsplatAsset.format === 'gsaf') {
            return resolveSource(gsplatAsset)
                .then((src) => loadGsaf(app, src.contents ?? fetch(src.url), config.gsafDecoderUrl, onProgress, loading.signal))
                .then(
                    (player) => ({ entity: player.entity, sequence: player, release: () => player.entity.destroy() }),
                    (err: Error) => {
                        if (!destroyed) console.log(err);
                        throw err;
                    }
                );
        }

        const key = `${gsplatAsset.format}:${gsplatAsset.url}`;
        let shared = gsplatAssets.get(key);
        if (!shared) {
            const asset = resolveSource(gsplatAsset).then(async (src) => ({
                asset: await loadGsplatAsset(app, src, onProgress, () => destroyed),
                filename: src.filename
            }));
            shared = { asset, users: 0 };
            gsplatAssets.set(key, shared);
            // a failed load is tried again by the next element that asks
            asset.catch(() => {
                if (gsplatAssets.get(key)?.asset === asset) gsplatAssets.delete(key);
            });
        }
        const entry = shared;
        entry.users++;
        return entry.asset.then(
            ({ asset, filename }): SplatLoad => {
                const entity = createGsplatEntity(app, asset, filename);
                return {
                    entity,
                    sequence: null,
                    release: () => {
                        entity.destroy();
                        if (--entry.users > 0 || destroyed) return;
                        gsplatAssets.delete(key);
                        app.assets.remove(asset);
                        asset.unload();
                    }
                };
            },
            (err: Error) => {
                entry.users--;
                throw err;
            }
        );
    };

    // Collision: the document's, or the bootstrap's url for a v3 document that gives one. The
    // table it names says mesh or voxels; a bootstrap url says it by extension
    let collisionLoad: Promise<Collision> | undefined;
    const collision = settings.elements?.collision?.[0];
    const collisionAsset = collision
        ? 'mesh' in collision
            ? settings.assets.mesh?.[collision.mesh]
            : settings.assets.voxel?.[collision.voxel]
        : undefined;
    const collisionSource = native && config.collisionUrl ? config.collisionUrl : collisionAsset?.url;
    if (collisionSource) {
        const mesh =
            native && config.collisionUrl
                ? new URL(config.collisionUrl, location.href).pathname.toLowerCase().endsWith('.glb')
                : 'mesh' in collision;
        collisionLoad = resolveAsset.resolve(collisionSource).then((url) =>
            (mesh ? MeshCollision.fromGlb(app, url) : (loadVoxelCollision(url) as Promise<Collision>)).catch(
                (err: Error): null => {
                    console.warn(`Failed to load ${mesh ? 'mesh collision' : 'voxel data'}:`, err);
                    return null;
                }
            )
        );
    }

    // Sound: the first non-spatial one (phase 8 adds spatial and several). `autoplay` starts it
    // at the first user gesture
    let disposeAudio: (() => void) | undefined;
    const soundElement = settings.elements?.sound?.find((s) => s.distance === undefined);
    const audioAsset = soundElement ? settings.assets.audio?.[soundElement.audio] : undefined;
    if (soundElement && audioAsset && soundElement.autoplay) {
        let sound: HTMLAudioElement | null = null;
        void resolveAsset.resolve(audioAsset.url).then((url) => {
            if (destroyed) return;
            sound = new Audio(url);
            sound.crossOrigin = 'anonymous';
            sound.loop = soundElement.loop;
            sound.volume = soundElement.gain;
        });
        // an authoring tool editing the scene keeps it quiet; playing again waits for a click
        let editing = false;
        const unlock = () => {
            if (editing) return;
            void sound?.play();
            root.removeEventListener('click', unlock, { capture: true });
        };
        root.addEventListener('click', unlock, { capture: true });
        const modeChanged = events.on('authoringMode:changed', (mode: string) => {
            editing = mode === 'edit';
            if (!sound) return;
            sound.pause();
            sound.currentTime = 0;
            root.addEventListener('click', unlock, { capture: true });
        });
        disposeAudio = () => {
            root.removeEventListener('click', unlock, { capture: true });
            modeChanged.off();
            sound?.pause();
        };
    }

    // Create the viewer
    const viewer = new Viewer(global, resolveAsset, loadSplat, collisionLoad, remigrate);
    viewer.onDestroy(persistPreferences(events));
    viewer.onDestroy(() => quality.destroy());
    // methods taking an index also take a name, which must match exactly one entry
    // an entry by its index, or by its name: an element's own, else its node's
    const byName = (method: string, names: readonly (string | undefined)[], key: number | string) => {
        if (typeof key === 'number') return key;
        const matches = names.flatMap((name, i) => (name === key ? [i] : []));
        if (matches.length !== 1) {
            throw new Error(
                `${method}: '${key}' names ${matches.length === 0 ? 'no entry' : `${matches.length} entries`}`
            );
        }
        return matches[0];
    };
    const handle: ViewerHandle = {
        app,
        state,
        events,
        get annotations() {
            return viewer.settings.elements?.annotation ?? [];
        },
        get settings() {
            return viewer.settings;
        },
        get sceneBounds() {
            return viewer.sceneBounds;
        },
        get animations() {
            return viewer.animations;
        },
        applySettings: (next, applyOptions) => {
            if (viewer.destroyed) throw new Error('applySettings: the viewer has been destroyed');
            viewer.applySettings(next, false, applyOptions?.remap);
        },
        setCamera: (camera) =>
            viewer.setCamera(
                byName(
                    'setCamera',
                    (viewer.settings.elements?.camera ?? []).map((c) => elementName(viewer.settings, c)),
                    camera
                )
            ),
        playAnimation: (animation) =>
            viewer.playAnimation(
                byName('playAnimation', (viewer.settings.animations ?? []).map((a) => a.name), animation)
            ),
        stopAnimation: (animation) =>
            viewer.stopAnimation(
                byName('stopAnimation', (viewer.settings.animations ?? []).map((a) => a.name), animation)
            ),
        runActions: (actions) => viewer.runActions(actions),
        captureFrame: (captureOptions) => viewer.captureFrame(captureOptions),
        seek: (time) => viewer.seek(time),
        frameScene: () => viewer.frameScene(),
        resetCamera: () => viewer.resetCamera(),
        toggleWalk: () => viewer.toggleWalk(),
        selectAnnotation: (index) => viewer.selectAnnotation(index),
        setMoveInput: (x, z) => viewer.setMoveInput(x, z),
        requestFullscreen: () => viewer.requestFullscreen(),
        exitFullscreen: () => viewer.exitFullscreen(),
        startXR: (mode) => viewer.startXR(mode),
        endXR: () => viewer.endXR(),
        destroy: () => viewer.destroy()
    };
    // the /authoring entry's methods, on a key a host page doesn't see
    Object.defineProperty(handle, AUTHORING, {
        value: {
            getViewPose: (node?: number) => viewer.getViewPose(node),
            setViewPose: (pose: CameraPose, node?: number, transition?: boolean) =>
                viewer.setViewPose(pose, node, transition),
            setMode: (mode: 'edit' | 'play') => viewer.setMode(mode),
            setEditView: (position: ArrayLike<number>, target: ArrayLike<number>, fov: number, reach?: number) =>
                viewer.setEditView(position, target, fov, reach),
            previewAnimation: (index: number | null, time: number, through?: number | null) =>
                viewer.previewAnimation(index, time, through),
            setViewThrough: (camera: number | null) => viewer.setViewThrough(camera),
            setPlayingEffects: (effects: readonly number[] | null) => viewer.setPlayingEffects(effects),
            setEditHidden: (hidden: EditHidden) => viewer.setEditHidden(hidden),
            camera,
            nodeEntity: (node: number | undefined) => viewer.graph.entity(node),
            toWorld: (node: number | undefined, point: ArrayLike<number>) => viewer.graph.toWorld(node, point),
            splatEntity: (index: number) => viewer.splatEntity(index),
            splatSequence: (index: number) => viewer.splatSequence(index),
            // the picker is made on load
            pick: (x: number, y: number) => (viewer.picker ? viewer.picker.pick(x, y) : Promise.resolve(null))
        }
    });

    // The built-in controls use the same handle returned to an embedding host.
    const disposeUI = config.ui
        ? initUI(
              global,
              handle,
              () => viewer.picker,
              () => viewer.cameraManager?.transitionProgress() ?? 1,
              (index) => viewer.graph.entity(index)
          )
        : null;
    viewer.onDestroy(() => {
        destroyed = true;
        loading.abort();
    });
    viewer.onDestroy(disposeCanvas);
    if (disposeUI) {
        viewer.onDestroy(disposeUI);
    }
    if (disposeAudio) {
        viewer.onDestroy(disposeAudio);
    }

    return handle;
};

console.log(`SuperSplat Viewer v${appVersion} | Engine v${engineVersion} (${engineRevision})`);

export type { CaptureResult } from './capture';
export type { CreateViewerOptions, ViewerAssets, ViewerFlags } from './options';
export type {
    ApplySettingsOptions,
    CaptureOptions,
    EventSource,
    QualityLevel,
    ViewerHandle,
    ViewerState,
    XrMode
} from './types';
export { createViewer };
