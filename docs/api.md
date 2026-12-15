# API Reference

Embedding, runtime control and settings for `@playcanvas/supersplat-viewer`.

## Choosing how to instance the viewer

There are two ways to put the viewer on a page. Both run the same viewer; they differ in who owns the page around it.

- **`renderViewerHtml` returns a complete page**, the SuperSplat viewer as shipped, which you serve on its own, usually in an iframe. It runs anywhere that can call a function at build or serve time, needs no engine in your bundle, and is isolated from your page's styles, scripts and globals. It is configured with data only: asset URLs, settings, defaults for the viewer's flags, theme tokens in `headExtras` and URL parameters. Once served you have no handle on it.
- **`createViewer` mounts the viewer in an element of your own page.** You bundle it with your app and the engine, and it returns a handle with observable state, events and commands. It is the way to integrate with the viewer and to own its surroundings: your own controls, overlays inside the container, your own info panel or none (`onInfo`), or no built-in UI at all (`ui: false`).

Choose `renderViewerHtml` for an embed you hand over or drop into a page, such as a CMS, a static site, a single self-contained file or someone else's site. Choose `createViewer` for an app built around the viewer, or a product that wants its own look and identity around it. Options that customise or replace the built-in UI belong to `createViewer`; a generated page stays the SuperSplat viewer as shipped.

## Embedding the viewer

If you generate a page around the viewer, use `renderViewerHtml`. It returns a complete
document, with your asset URLs and settings supplied through a single JSON block:

```ts
import { renderViewerHtml } from '@playcanvas/supersplat-viewer';

const document = renderViewerHtml({
    bootstrap: {
        settings,                      // an object, or omit and set settingsUrl
        contentUrl: 'scene.sog',
        posterUrl: 'poster.jpg',
        flags: { lang: 'de', noanim: true }   // defaults for the viewer's switches
    },
    title: 'My scene',                 // the browser tab's title
    baseHref: '/viewer/',              // serving from a sub-path
    backgroundColor: [0, 0, 0],        // components are 0..1, not 0..255
    headExtras: '<script src="analytics.js"></script>',
    inlineCss: true                    // no sibling index.css needed
});
```

Called with no options it returns the document the package ships, unmodified. URL parameters
on the served page override the bootstrap's asset URLs, so an embed stays overridable per
instance — except an inline `settings` object, which takes precedence over `?settings=`.

The bootstrap's `flags` are the document's defaults for the same switches `createViewer` takes (`ui`, `noanim`, `lang`, `aa`, `budget` and the rest), so a page that should always open in German or paused does not depend on every link carrying `?lang=de&noanim`. URL parameters still win: a switch parameter such as `?noanim` can turn its flag on but not off, while `?hpr` and `?aa` take a value and so work either way. `exposeGlobals` is not a bootstrap flag, as the document always publishes the `window.*` hooks.

The bootstrap's `start` and `annotationHtml` are `createViewer`'s `start` and `annotationContent` as data, for a host that renders the page on its server: where its deep link starts the experience, and html per annotation index for the panels ([Deep links and annotation content](#deep-links-and-annotation-content)). Neither has a URL parameter: the host reads its own URL and decides.

Set both `inlineCss` and `inlineJs` for a single self-contained file, with the splat passed as
a `data:` URI in `contentUrl` and the settings supplied inline through the bootstrap's
`settings` object — without an inline settings object the page still fetches `./settings.json`
from a sibling file. A `data:` URI has no filename and the splat format is chosen by the
name's extension, so name its content with the bootstrap's `contentFilename` (e.g.
`scene.sog`). The flags are independent, so a server that serves the bundle from its own
route can inline only the stylesheet.

A `.gsaf` sequence is decoded by a wasm module, `gsaf-decoder.wasm`, which ships beside `index.js` (and beside `dist/viewer.js`) and is fetched only when gsaf content loads, so serve it with the bundle as `application/wasm`. A document with no sibling files has nowhere to fetch it from: set the bootstrap's `gsafDecoderUrl` to the `data:` url the `@playcanvas/supersplat-viewer/gsaf-decoder` export provides, a separate entry so that nothing else bundles it.

```js
import { gsafDecoderDataUrl } from '@playcanvas/supersplat-viewer/gsaf-decoder';

renderViewerHtml({
    bootstrap: { settings, contentUrl: gsafDataUri, contentFilename: 'scene.gsaf', gsafDecoderUrl: gsafDecoderDataUrl },
    inlineCss: true,
    inlineJs: true
});
```

`gsafDecoderUrl` is also a `createViewer` option, for a host serving the wasm from elsewhere. It has no URL parameter, since a link could then run any wasm in the page's origin.

Version 4 `.spz` files, on their own or as the chunks of an `.lcc2` scene, are decompressed by the engine's ZSTD decoder, `zstd-decoder.wasm`, which ships and is fetched the same way: beside `index.js` (and `dist/viewer.js`), only when such a file loads. Its glue is loaded from a `blob:` url, so a page's Content-Security-Policy has to allow `blob:` scripts. `zstdDecoderUrl`, a bootstrap field and `createViewer` option with no URL parameter, points it elsewhere, e.g. a `data:` url for a document with no sibling files.

`html` is still exported as a raw string, but is **deprecated**: its formatting is not part of
this package's API and changes between releases, so pattern-matching it is unsupported. `css`
and `js` remain exported for serving (or writing) the stylesheet and bundle alongside a
rendered document that doesn't inline them.

## Creating a viewer in your own page

The `/viewer` subpath creates the viewer inside an element you supply, for an app that owns its
own page. `playcanvas` is a peer dependency of this entry, so your copy of the engine is the
one used:

```ts
import { createViewer } from '@playcanvas/supersplat-viewer/viewer';
import '@playcanvas/supersplat-viewer/viewer.css';

const viewer = await createViewer({
    container: document.getElementById('viewer'),   // you size it; the viewer fills it
    settings: './settings.json',                    // a URL, or a settings object
    contentUrl: './scene.sog',
    posterUrl: './poster.jpg'                       // optional, as are the other assets
});
```

The viewer builds its own subtree (canvas, UI and icons) inside the container, so **the
container needs a size**: an element with no height renders nothing. Every option other than
`container`, `settings` and `contentUrl` is optional; the switches are the programmatic form of
the [URL parameters](../README.md#url-parameters).

`createViewer` resolves once the graphics device exists and loading has started, not once the
scene is visible. It returns:

| Member | Purpose |
| --- | --- |
| `state` | Observable state. Writable keys (`cameraMode`, `performanceMode`, `showAnnotations`, `gamingControls`, `animationPaused`, `collisionOverlayEnabled`, `controlsHidden`, `inputEnabled`) apply at once; the rest are the viewer's to report and are `readonly` in the types |
| `events` | Fires `<key>:changed` with `(value, previous)` for every key of `state`, and `event` and `action` for the scene's events ([Events and actions](#events-and-actions)) |
| `annotations` | Annotation data in settings order, available as soon as creation resolves. Editing entries is unsupported |
| `captureFrame(options?)` | Renders offscreen, supersampled, and resolves to `{ width, height, data }` with `data` base64. Waits for the first frame |
| `seek(time)` | Selects the animation camera and seeks in seconds, preserving pause state; for an animated splat sequence, seeks the sequence and leaves the camera alone. Requires a loaded viewer with an animation; throws for non-finite time or after destruction. Requests rendering without waiting for a frame |
| `frameScene()` | Frames the whole scene, in orbit mode; requires `state.loaded` |
| `resetCamera()` | Restores the fly/walk entry spawn, or the authored initial view in orbit mode; requires `state.loaded` |
| `toggleWalk()` | Enters walk mode or restores the previous mode. Does nothing if `walkAllowed` is false; requires `state.loaded` |
| `selectAnnotation(index)` | Selects a zero-based annotation index and transitions to its orbit camera. Pass `null` to clear selection without starting another camera movement; requires `state.loaded` |
| `runActions(actions)` | Runs a list of actions in order, as a scene event runs its list; requires `state.loaded` |
| `setMoveInput(x, z)` | Holds normalized camera-relative movement in fly/walk, with positive x right and positive z forward. Send `(0, 0)` to stop; requires `state.loaded` |
| `requestFullscreen()` / `exitFullscreen()` | Enter or leave fullscreen for this viewer. Return promises; available before scene readiness |
| `startXR('ar' \| 'vr')` / `endXR()` | Start or end an immersive session. Return promises; starting requires `state.loaded` |
| `destroy()` | Releases the engine application, the graphics context, every listener and the subtree. Idempotent |
| `app` | The underlying PlayCanvas application, for anything this API doesn't cover |

Wait for the first frame through `state`, which is also how you'd drive a loading indicator:

```ts
viewer.events.on('progress:changed', (progress) => console.log(`${progress}%`));
viewer.events.on('loaded:changed', () => console.log('first frame rendered'));
```

Several viewers can share a page. Each owns its subtree and its own engine application, and
nothing is published to `window` unless you ask for it with `exposeGlobals`. Keyboard and
gamepad input is the exception, because those listeners cannot be routed by hit-testing: clear
`state.inputEnabled` on the instances that should ignore them, and while your own controls have
focus.

Always `destroy()` a viewer you are finished with. Browsers cap live WebGL contexts at around
16, so a component that mounts and unmounts without tearing down will stop rendering.

### Controlling playback

The host and built-in playback controls use the same API. Host changes update the buttons and timeline automatically; the same calls work with `ui: false` and custom controls. Read the current state when attaching controls, then subscribe to its change events.

```ts
const stopAt = (seconds: number) => {
    viewer.state.animationPaused = true;
    viewer.seek(seconds);
};

// Seek requires the first complete frame, unlike createViewer's creation promise.
if (viewer.state.loaded) {
    stopAt(3);
} else {
    viewer.events.once('loaded:changed', () => stopAt(3));
}

// Resume, including when another camera mode is active.
const play = () => {
    viewer.state.cameraMode = 'anim';
    viewer.state.animationPaused = false;
};
```

An animated splat sequence (a `.gsaf` content url) is the timeline instead: `hasSequence` is true, `hasAnimation`, `animationDuration`, `animationTime`, `animationPaused` and `seek()` describe the sequence's frames, which play in every camera mode, and the camera has no animation of its own, so setting `cameraMode` to `'anim'` is undone. A sequence loops. On WebGL it shows its first frame only and has no timeline.

`animationTime`, `animationDuration`, `hasAnimation` and `hasSequence` are read-only observations. Seeking wraps repeat tracks and clamps once and ping-pong tracks to their duration. It preserves pause state; pause first to stop at the requested time. Hosts can pause from `animationTime:changed` to respond to a playback threshold, at the viewer's update cadence.

Dragging the built-in timeline pauses playback. Releasing or cancelling the drag does not restore an earlier pause flag, so it cannot undo a host command issued during scrubbing. Use Play to resume. The standalone `window.scrubTo` hook retains its pause-and-wait-for-frame behavior; `seek()` itself is synchronous.

### Controlling the camera

After loading, set `viewer.state.cameraMode` to select orbit, fly or animation mode. Check `state.walkAllowed` before selecting walk mode; it requires collision data and a scene large enough to walk in. `toggleWalk()` provides the built-in walk button's behavior, returning to the previous mode on the next call, including when the host entered walk by writing the state directly. Mode changes update the built-in buttons automatically.

`frameScene()` switches to orbit and frames the full scene. `resetCamera()` preserves fly/walk mode and restores the spawn recorded when that mode was entered; from orbit or animation it restores the authored initial view in orbit mode, falling back to scene framing when no initial view exists. Both start a camera transition and return immediately. These commands work with the built-in UI or with `ui: false`.

Camera commands throw before `state.loaded` or after destruction, matching `seek()`. In particular, `frameScene()` now reports those invalid calls instead of silently doing nothing. Desktop gaming controls still depend on the browser's pointer-lock rules; enter them from a user gesture.

### Replacement movement controls

`setMoveInput(x, z)` supplies held movement for a custom joystick or directional buttons. Values must be finite and are clamped independently to `[-1, 1]`. Positive x strafes right; positive z moves forward in the camera's basis, along the ground in walk mode. Movement uses the normal camera/collision path and cancels target navigation. It does not select a camera mode, so select fly or walk first; calls in other modes or XR are ignored and are not queued.

```ts
// After loading, when a directional control is pressed:
viewer.state.cameraMode = 'fly';
viewer.setMoveInput(0, 1);

// On release, pointercancel, lostpointercapture or control unmount:
viewer.setMoveInput(0, 0);
```

The value stays active until replaced. The viewer clears it on camera/XR mode changes, window blur, document visibility changes and destruction. This explicit command works independently of `gamingControls`, `inputMode` and `inputEnabled`; the latter continues to gate keyboard/gamepad input. The built-in touch joystick uses the same command and clears its held input when hidden or cancelled. Canvas touch gestures remain part of the core input system with or without the overlay. Real touch-device gesture and capture checks remain necessary alongside the simulated harness checks.

### Saved preferences

`performanceMode`, `gamingControls` and `showAnnotations` load from and write changes to the existing origin-wide local-storage keys, with or without the built-in UI. Creation does not write defaults; the legacy `retinaDisplay` migration is preserved. A new viewer reads the saved values; already-mounted viewers keep their own state rather than synchronizing through storage. The host can change these preferences through the corresponding writable state fields. Storage denial or quota errors leave the viewer usable, and destruction removes its persistence subscriptions. The built-in UI also remembers whether its controls panel is open, under the origin-wide key `controlsPanelOpen`; it is open for a new visitor until they close it. The XR menu remembers whether the floor grid shows in a scene without collision, under `xrGrid`; it shows until the user turns it off.

### Controlling annotations

`viewer.annotations` contains each annotation's title, text, position, camera and optional extras. Indices follow settings order and stay fixed for the instance. Treat the data as read-only; runtime annotation editing is not supported.

`state.selectedAnnotation` is the selected index, or `null` when nothing is selected. Observe `selectedAnnotation:changed` to update custom controls or panels; it fires when the index changes. The built-in hotspots and previous/next buttons use the same `selectAnnotation(index)` command as the host:

```ts
viewer.events.on('selectedAnnotation:changed', (index, previous) => {
    const annotation = index === null ? null : viewer.annotations[index];
    console.log('Selected annotation', annotation, 'previous index', previous);
});

const selectFirst = () => {
    if (viewer.annotations.length) viewer.selectAnnotation(0);
};
if (viewer.state.loaded) selectFirst();
else viewer.events.once('loaded:changed', selectFirst);
```

Selection switches to orbit and transitions to the annotation's authored camera without changing the animation pause flag. Selecting the same index again navigates again. `selectAnnotation(null)` clears selection while leaving the camera and any transition alone. Commands return immediately and throw before readiness, after destruction, or for an index that is not an integer in range. Clearing an empty annotation list is valid.

With `ui: false`, the same data, selection and camera navigation are available; the host supplies presentation. `state.showAnnotations` controls built-in visibility and does not clear selection, so showing annotations again restores the selected panel. The built-in navigator retains its last title and navigation position after dismissal, greyed out while nothing is selected; clicking it selects that annotation again. Clicking elsewhere inside this viewer clears selection; clicking host controls or another viewer does not.

### Deep links and annotation content

Two options let a host link into an experience and present its annotations its own way. The viewer has no URL format of its own: the host reads its own URL, so its address scheme, which links it allows and what following one does stay the host's.

`start: { camera }` starts the experience at a camera, by its name (its own, else its node's), and `start: { annotation }` at an annotation, by its title: selected from the start, its `select` actions running, with its camera live at its view. Either takes the place of the document's start camera, and start animations that move a camera don't play, so they don't take the view from there; the others do. A name that matches nothing is ignored.

```ts
const params = new URLSearchParams(location.search);
const viewer = await createViewer({
    container,
    settings,
    start: { camera: params.get('camera') ?? undefined, annotation: params.get('annotation') ?? undefined }
});
```

`annotationContent(index)` gives an annotation's panel content in place of its title and text: html, or a node the host made. It is called as the panel takes an annotation; `null` or `undefined` shows its own title and text. Html is inserted as it is, so sanitise anything a user wrote. The panel keeps the viewer's frame and placement beside the hotspot; it is as wide as the content up to the view's width, scrolls when taller than the view, and takes pointer input, so links and buttons work, and a click in it doesn't deselect the annotation. Following a link is the host's to arrange (a target, or a handler of its own). Ignored when `ui` is `false`.

```ts
createViewer({
    container,
    settings,
    annotationContent: (index) => renderAnnotation(settings.elements.annotation[index]) // the host's own, sanitised
});
```

### Events and actions

A v3 scene's volumes, annotations and animations fire events that run lists of actions (`docs/experience-settings-v3.md` §2.6): the camera entering a volume plays an animation, an annotation's selection fades a splat, a marker on a tour's clock notifies the page. The viewer reports each while the experience plays:

```ts
viewer.events.on('event', (source, name) => {
    // source is { volume }, { annotation } or { animation, marker? }; name is 'enter', 'exit',
    // 'click', 'select', 'deselect', 'end', 'interrupt' or 'marker'
    console.log('event', name, source);
});
viewer.events.on('action', (action, source) => {
    // `custom` does nothing but this; wire its name to anything on the page
    if (action.action === 'custom') console.log('custom action', action.name, 'from', source);
});
```

`runActions(actions)` runs a list from the page, with `source` null: `viewer.runActions([{ action: 'playAnimation', animation: 1 }])`. Actions naming an entry that doesn't exist, and actions the viewer doesn't know, are skipped. `openScene` only notifies the page for now. Volume clicks are looked for only when a volume has click actions: the click's pick point, the splats under it, must land inside the volume.

### Fullscreen and XR

Fullscreen and XR commands work with the built-in controls or `ui: false`. Call entry commands directly from a user gesture, such as a button click, and handle their rejected promises when the browser refuses permission. Fullscreen does not require scene readiness; XR entry requires `state.loaded`.

```ts
fullscreenButton.addEventListener('click', () => {
    viewer.requestFullscreen().catch(showError);
});
vrButton.addEventListener('click', () => {
    viewer.startXR('vr').catch(showError);
});
viewer.events.on('isFullscreen:changed', updateControls);
viewer.events.on('xrMode:changed', updateControls);
```

Native fullscreen targets the container you passed to `createViewer`, so anything you show over the viewer inside it, such as your own info panel, stays visible. Read-only `state.isFullscreen` follows browser entry and exit, including Escape, and the built-in buttons follow host commands. `exitFullscreen()` is a no-op when another element owns fullscreen. Without native fullscreen support, an iframe retains the legacy `requestFullscreen` / `exitFullscreen` parent messages: the promise resolves when sent and `isFullscreen` reports the requested state, because that bridge has no acknowledgement. An unsupported top-level page rejects entry. Automatic entry/exit on orientation changes remains a built-in UI policy; replacement controls choose their own policy.

`state.canStartAR` and `state.canStartVR` report availability on the current renderer. `hasAR` and `hasVR` also include sessions that could work after a WebGL reload. Subscribe to their change events because capability checks can finish after creation. The built-in UI offers the reload prompt; `startXR()` itself never reloads the page and rejects when the current renderer cannot host the session. Browser permission and device availability can still prevent entry.

Read-only `state.xrMode` is `'ar'`, `'vr'` or `null` and follows both API and browser-initiated session exit. `startXR()` resolves when the session starts; it rejects invalid modes and attempts while a session is active, starting or ending. `endXR()` resolves on session exit, is a no-op while idle, and rejects during startup or another pending exit. All four methods reject after destruction; destruction also rejects outstanding API waits. Browser session requests themselves cannot be cancelled, so native XR teardown while a permission request is open still needs device testing.

On standalone headsets (Meta Quest and Pico browsers), sessions render with fixed foveation, a 72 Hz target where supported and a 1 million splat budget, or the `budget` option when it is set. In performance mode they also render at 0.8x resolution, chosen when the session starts. The 2D budget returns when the session ends.

During a session, squeezing both grips, or making fists with tracked hands, drags, turns and scales the scene: about the user's feet in VR, and about their hands in AR. The scene returns to its authored placement when the session ends.

### Restyling

Set CSS custom properties on the instance root to change the built-in UI's palette and font.

```css
#viewer .sse-viewer {
    --sse-accent: #09f;
    --sse-bkg: #204;
    --sse-text-light: #fff;
    --sse-font: system-ui, sans-serif;
}
```

Use `--sse-text` for normal text, `--sse-text-light` for the strongest emphasis, and `--sse-text-dark` and `--sse-text-darkest` for lower emphasis. The background palette is `--sse-bkg`, `--sse-bkg-light`, `--sse-bkg-dark` and `--sse-bkg-darkest`. Use `--sse-accent` for highlights, `--sse-grip` for drag handles and `--sse-font` for the font family. If your accent is close to `--sse-text-light`, set `--sse-loading-track` to a contrasting colour so loading progress stays visible.

These properties are the supported styling API. The built-in layout, its internal selectors and the way individual controls use the palette can change between releases.

For more than a retheme, pass `ui: false`. The viewer creates the canvas and retains core input handling, including keyboard/gamepad input gated by `state.inputEnabled`. It omits the overlay, annotation presentation and built-in controls; render your own controls through the viewer handle. Note that the touch joystick, the fullscreen button and
the AR/VR fallback prompt are part of the UI you are replacing, so those affordances become
yours too. Everything between the two, replacing some of the UI but keeping the rest, is not
supported yet, apart from the info panel below.

### Your own info panel

The toolbar's info button opens the viewer's info panel: what is running, its version and the GPU. Pass `onInfo` to show your own panel instead. The viewer then calls it when the button is pressed and never opens its own.

```ts
const viewer = await createViewer({
    container,
    settings,
    contentUrl,
    onInfo: () => myInfoPanel.toggle()
});
```

Render the panel inside `container` so it stays visible in fullscreen. Its contents, open state and closing are yours; the keyboard shortcuts stay in the viewer's controls panel, on its Global page (Shift+H).

Pass `onInfo: false` for no info at all. The info button is removed from the toolbar and the viewer's info panel never opens, however the built-in UI changes in future.

`onInfo` is a `createViewer` option only: a document from `renderViewerHtml` cannot carry a function, and is the viewer as shipped, info panel included.

[The custom UI example](https://github.com/playcanvas/supersplat-viewer/blob/main/src/dev/custom-ui.html) demonstrates loading, playback, camera modes, directional movement, annotations, preferences and fullscreen/XR using only the handle and documented state events. Run it locally at `/custom-ui?content=./scene.ply&settings=./settings.json` (`&webgl` selects WebGL). It is a development example, not a React package or a published UI component. Its controls live outside the fullscreen container, so use Escape or the browser's exit affordance to leave fullscreen.

## Settings

The `/settings` subpath exports the schema types plus helpers for generating, validating and
migrating a `settings.json` file:

```ts
import {
    defaultSettings,
    importSettings,
    validateSettings,
    POST_EFFECT_RANGES,
    type ExperienceSettings
} from '@playcanvas/supersplat-viewer/settings';

// a complete settings object every tool agrees on; pass 'object' to frame a subject
// from outside rather than a captured space from within
const settings: ExperienceSettings = defaultSettings();

// throws on invalid input, naming the offending field
validateSettings(json);

// additionally check the authoring bounds — stricter than what the viewer will render,
// so existing files may fail. Producers writing new settings should enable it
validateSettings(json, { limits: true });

// migrates older versions forward; does not mutate its argument
const migrated = importSettings(json);

// the bounds are data, so an editor UI can drive a slider from the same numbers
const { min, max, step } = POST_EFFECT_RANGES.bloom.intensity;
```

`CAMERA_FOV_RANGE`, `POST_EFFECT_RANGES`, `ANIM_TRACK_LIMITS` and `ANNOTATION_LIMITS` are
exported as data, so an editor UI can drive sliders from the same bounds the validator uses.
They are frozen at runtime.

## Settings Schema

The `settings.json` file uses the schema below (defined in TypeScript and exported from `@playcanvas/supersplat-viewer/settings`). Legacy v1 settings produced by older SuperSplat releases are automatically migrated to v2 on load.

```typescript
type AnimTrack = {
    name: string,
    duration: number,
    frameRate: number,
    loopMode: 'none' | 'repeat' | 'pingpong',
    interpolation: 'step' | 'spline',
    smoothness: number,
    keyframes: {
        times: number[],
        values: {
            position: number[],
            target: number[],
            fov: number[],
        }
    }
};

type CameraPose = {
    position: [number, number, number],
    target: [number, number, number],
    fov: number
};

type Camera = {
    initial: CameraPose
};

type Annotation = {
    position: [number, number, number],
    title: string,
    text: string,
    extras?: any,
    camera: Camera
};

type PostEffectSettings = {
    sharpness: { enabled: boolean, amount: number },
    bloom:     { enabled: boolean, intensity: number, blurLevel: number },
    grading:   { enabled: boolean, brightness: number, contrast: number, saturation: number, tint: [number, number, number] },
    vignette:  { enabled: boolean, intensity: number, inner: number, outer: number, curvature: number },
    fringing:  { enabled: boolean, intensity: number }
};

type ExperienceSettings = {
    version: 2,
    tonemapping: 'none' | 'linear' | 'filmic' | 'hejl' | 'aces' | 'aces2' | 'neutral',
    highPrecisionRendering: boolean,
    soundUrl?: string,
    background: {
        color: [number, number, number],
        skyboxUrl?: string
    },
    postEffectSettings: PostEffectSettings,
    animTracks: AnimTrack[],
    cameras: Camera[],
    annotations: Annotation[],
    startMode: 'default' | 'animTrack' | 'annotation'
};
```

### Example settings.json

```json
{
    "version": 2,
    "tonemapping": "none",
    "highPrecisionRendering": false,
    "background": {
        "color": [0, 0, 0]
    },
    "postEffectSettings": {
        "sharpness": { "enabled": false, "amount": 0 },
        "bloom":     { "enabled": false, "intensity": 0.1, "blurLevel": 2 },
        "grading":   { "enabled": false, "brightness": 1, "contrast": 1, "saturation": 1, "tint": [1, 1, 1] },
        "vignette":  { "enabled": false, "intensity": 0.5, "inner": 0.3, "outer": 0.75, "curvature": 1 },
        "fringing":  { "enabled": false, "intensity": 0.5 }
    },
    "animTracks": [],
    "cameras": [
        {
            "initial": {
                "position": [0, 1, -1],
                "target": [0, 0, 0],
                "fov": 60
            }
        }
    ],
    "annotations": [],
    "startMode": "default"
}
```
