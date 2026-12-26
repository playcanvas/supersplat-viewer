# Experience Settings v3

**Status:** design settled on 2026-11-20, not implemented. A draft schema is in [`src/schemas/v3.ts`](../src/schemas/v3.ts) (not wired into `importSettings`). The full working version of this document, with the current-state analysis and the history of the decisions, was trimmed into this spec on 2026-11-20.
**Scope:** `@playcanvas/supersplat-viewer`, `monorepo/services/super-splat-server`, `supersplat` (editor), `@playcanvas/splat-transform`
**Author:** Donovan Hutchence

## 1. Why v3

v2 describes exactly one splat, at most one sound and at most one skybox, with no transforms, and only ever uses its first camera and animation track. v3 needs:

- **Several splats in one scene**, switched, layered or blended, plus several spatial sounds. Still one scene and one background.
- **A hierarchy tools can edit:** reorienting a published scene without recompressing it, and the editor's planned scene hierarchy exporting one-to-one.
- **Live authoring through the viewer itself:** a web Studio, editor previews and local tools render through `createViewer` and update as settings change, instead of reimplementing it.
- **Building blocks for interactive experiences:** volumes, gaussian effects and animations that play on events.

**Principle.** `settings.json` describes the *experience*, including every asset it needs. API options and standalone URL params configure the viewer *instance* (`ui`, `renderer` and so on) and stay outside the schema. The bootstrap keeps `settings`/`settingsUrl` and `contentUrl` (as a prefetch hint, §2.2); its other asset URLs (`skyboxUrl`, `collisionUrl`) become overrides, read only when present. `posterUrl` stays viewer-instance configuration: a loading image, not part of the experience.

## 2. Format

```jsonc
{
  "version": 3,

  // All relative asset URLs resolve against this. Default: the directory the
  // settings file was fetched from. See §2.2 for the inline case.
  "baseUrl": ".",

  // Assets grouped by what the data is, not what it is used for. Everything
  // in the document is referenced by its index in its array, as in glTF:
  // a splat's `gsplat: 1` is `assets.gsplat[1]`. `name` is optional, for
  // display, and need not be unique. Assets are the shared data elements use;
  // one asset can serve several elements. A splat asset names its `format`;
  // the viewer never infers it from the url.
  "assets": {
    "gsplat": [
      { "name": "Summer", "url": "summer/lod-meta.json", "format": "streamed-sog" },   // 0
      { "name": "Winter", "url": "winter/lod-meta.json", "format": "streamed-sog" },   // 1
      { "url": "furniture.sog", "format": "sog" }                                      // 2
    ],
    "image": [{ "url": "skybox.webp" }],                     // 0, equirectangular
    "audio": [{ "url": "ambience.mp3" },                     // 0
              { "url": "water.mp3" }],                       // 1
    "mesh":  [],                                             // e.g. { "url": "scene.glb" }
    "voxel": [{ "url": "scene.voxel.json" }]                 // 0, the .bin sits beside it
  },

  // How the whole scene renders, whatever camera it is seen through.
  "rendering": {
    "highPrecisionRendering": false,
    // Optional; absent means no fog. Nearly opaque at `distance` world units (§2.4).
    "fog": { "color": [0.8, 0.85, 0.9], "distance": 40 }
  },

  // Looks: tone mapping and post effects, presets cameras share (§2.4). At
  // least one; a camera with no `look` takes the first.
  "looks": [
    {
      "name": "Day",
      "tonemapping": "linear",
      "postEffects": {
        "sharpness": { "enabled": false, "amount": 0.04 },
        "bloom":     { "enabled": false, "intensity": 0.1, "blurLevel": 3 },
        "grading":   { "enabled": false, "brightness": 1.0, "contrast": 1, "saturation": 1, "tint": [1, 1, 1] },
        "vignette":  { "enabled": false, "intensity": 0.62, "inner": 0.3, "outer": 0.75, "curvature": 1 },
        "fringing":  { "enabled": false, "intensity": 100 }
      }
    }
  ],

  // One scene, one background. The skybox is an equirectangular image or the
  // engine's dynamic sky; both take `rotation` (degrees about the vertical
  // axis, default 0), `brightness` (default 1) and `contrast` (default 1).
  "background": {
    "color": [0, 0, 0],
    "skybox": { "type": "image", "image": 0, "rotation": 0, "brightness": 1, "contrast": 1 }
    // or a dynamic sky:
    // "skybox": { "type": "dynamic", "timeOfDay": 16.5, "clouds": "volumetric",
    //             "cloudCoverage": 0.45, "rotation": 0, "brightness": 1, "contrast": 1 }
  },

  // The scene hierarchy, as in glTF: a flat array of nodes, each node's
  // `children` naming nodes by index. Nodes give spatial layout and grouping
  // only: an optional `name` (for display, need not be unique), `transform`
  // and `children`. A node has at most one parent; nodes with none are
  // top-level. Here node 0 holds everything, so its transform reorients the
  // whole scene (§2.1).
  "nodes": [
    { "name": "Scene", "transform": { "position": [0, 0, 0], "rotation": [0, 0, 0], "scale": 1 },
      "children": [1, 2, 3, 4, 9, 10, 11] },                             // 0
    { "name": "Garden", "children": [5, 6] },                            // 1
    { "name": "Furniture", "transform": { "rotation": [0, 90, 0] } },    // 2
    { "name": "Fountain", "transform": { "position": [1, 0.5, -2] }, "children": [7] },  // 3
    { "name": "Entrance", "transform": { "position": [1.7, 2.4, 0], "rotation": [0, 90, 0] } },  // 4
    { "name": "Trunk", "transform": { "position": [2, 1, 0] } },         // 5
    { "name": "Crown", "transform": { "position": [2, 3, 0] } },         // 6
    { "name": "Basin" },                                                 // 7
    { "name": "Tour", "lookAt": { "node": 11 } },                        // 8 turned to its parent, node 11
    { "name": "Doorway view", "transform": { "position": [0.5, 1.6, -1] } },  // 9
    { "transform": { "position": [0.5, 1.2, -3] } },                     // 10 the doorway annotation
    { "name": "Tour target", "children": [8] }                           // 11 what the tour looks at, and carries
  ],

  // Elements: what is in the scene, grouped by type as assets are, each
  // entry naming the node that places it (effects name a volume instead). A node can carry any number of elements. A reference's key
  // names its table: `"sound": 1` is `elements.sound[1]`. Any element may have
  // a `name`.
  "elements": {
    // `visible` and its transition switch, layer and crossfade splats (§2.3).
    "splat": [
      { "node": 1, "gsplat": 0 },                                          // 0 summer
      { "node": 1, "gsplat": 1, "visible": false,                          // 1 winter, same place,
        "transition": { "type": "dissolve", "duration": 2 } },             //   dissolving in
      { "node": 2, "gsplat": 2 }                                           // 2 furniture
    ],

    "camera": [
      {
        "name": "Entrance",
        // at its node's transform, looking down the node's -Z; `focus` is the
        // distance ahead to orbit's centre, in the node's units
        "node": 4,
        "fov": 75, "focus": 1.3,
        "look": 0,                     // an index into looks; default 0
        // What the user may do while this camera is live (§2.3). All optional.
        "controls": {
          "modes": ["orbit", "fly"],   // camera modes offered; default: all; [] locks it
          "mode": "orbit",             // the mode it starts in; required with modes
          "orbit": {
            "pitch": [-20, 30],        // degrees below and above the view's elevation
            "yaw": [-90, 90],          // degrees either side of the view's heading
            "distance": [0.5, 2],      // factors of the view's distance: half to double
            "pan": false               // default true
          },
          "bounds": 1                  // keeps the focus point (orbit) or camera inside volume 1
        },
        "transition": { "type": "blend", "duration": 1.5 },  // how the view arrives; default a cut
        "listed": true                 // offered in the viewer's camera picker, by name
      },
      {
        // a locked camera the tour moves; the user's input hands the view to camera 0. Its
        // node looks at node 11, the focus point, so it has no `focus`
        "name": "Tour", "node": 8, "fov": 75,
        "controls": { "modes": [], "takeover": 0 }
      },
      {
        // the doorway annotation's view; a blend without a duration takes longer for a longer move
        "node": 9, "fov": 60, "focus": 2,
        "controls": { "mode": "orbit" },
        "transition": { "type": "blend" }
      }
    ],

    // A sound with a `distance` is 3D: it sits at its node, heard from there up
    // to `distance` away, in node units. Without one it plays flat, a backtrack.
    // `gain` is loudness, 0..1; `pitch` the playback rate, 0.25..4 (default 1).
    "sound": [
      { "audio": 0, "gain": 0.4, "loop": true, "autoplay": true },                          // 0 ambience
      { "node": 3, "audio": 1, "distance": 20, "gain": 1, "loop": true, "autoplay": false } // 1 water
    ],

    // At most one for now; names the table it indexes.
    "collision": [ { "node": 1, "voxel": 0 } ],

    // Volumes are regions for effects and events: the union of their shapes,
    // each in the engine's shapes, centred on its own node, a child of the
    // volume's. Their events run actions when the camera enters or leaves
    // them, or a click's pick point lands inside (§2.6).
    "volume": [
      { "node": 1, "falloff": 0.3, "shapes": [                                      // 0 around a tree:
          { "node": 5, "shape": "cylinder", "radius": 0.4, "height": 2 },           //   its trunk
          { "node": 6, "shape": "sphere", "radius": 1.5 } ] },                      //   and its crown
      { "node": 3, "shapes": [ { "node": 7, "shape": "sphere", "radius": 3 } ], "on": {  // 1 around the fountain
          "enter": [ { "action": "playSound", "sound": 1 },
                     { "action": "set", "target": { "splat": 1 }, "values": { "visible": 1 } } ],
          "exit":  [ { "action": "stopSound", "sound": 1 },
                     { "action": "set", "target": { "splat": 1 }, "values": { "visible": 0 } } ],
          "click": [ { "action": "selectAnnotation", "annotation": 0 } ] } }
    ],

    // Built-in effects on the gaussians inside a volume.
    "effect": [
      { "volume": 0, "type": "hide", "splats": [0] },                    // the tree hidden
      { "volume": 1, "type": "hide", "invert": true, "enabled": false }  // all but the fountain, off until set
    ],

    // Annotations: each at the origin of a node of its own; a view is in that node's space.
    "annotation": [
      {
        "name": "doorway",
        "node": 10,
        "title": "Doorway",
        "text": "…",
        "camera": 2,                                  // optional: camera 2 in place of annotationCamera
        "link": { "scene": "a1b2c3d4" },              // another scene, resolved by the host
        "on": { "select": [ { "action": "playSound", "sound": 1 } ] }
      }
    ]
  },

  // Animations: self-contained tracks played together on one clock (§2.5).
  // Each track's `duration`, `loopMode` and `interpolation` define its whole
  // curve; the animation's `duration` and `loopMode` drive the clock. All
  // times are in seconds. A track targets an element by type and index, or a
  // scene-wide setting; value names are relative to the target. Markers fire
  // actions when playback passes them, not when seeking.
  "animations": [
    {
      "name": "Tour",
      "controllable": true,   // listed in the timeline's dropdown, by name
      "duration": 20, "loopMode": "repeat",
      "tracks": [
        {
          // the Tour camera moves with its node: the node's position (relative to its parent, the
          // Tour target), and its roll about the view
          "target": { "node": 8 },
          "duration": 20, "loopMode": "repeat", "interpolation": "spline", "smoothness": 1,
          // two keys at 10 s are a cut: the first ends one shot, the second starts the next
          "keyframes": { "times": [0, 5, 10, 10, 15, 20],
                         "values": { "position": [ /* … */ ], "roll": [ /* … */ ] } }
        },
        {
          // and turns to the node its node looks at, its parent, which moves it too
          "target": { "node": 11 },
          "duration": 20, "loopMode": "repeat", "interpolation": "spline", "smoothness": 1,
          "keyframes": { "times": [0, 5, 10, 10, 15, 20], "values": { "position": [ /* … */ ] } }
        },
        {
          "target": { "camera": 1 },
          "duration": 20, "loopMode": "none", "interpolation": "linear",
          // fade through black around the cut: 0 = clear, 1 = black
          "keyframes": { "times": [9.5, 10, 10.5], "values": { "fade": [0, 1, 0] } }
        },
        {
          "target": { "setting": "background.skybox" },
          "duration": 20, "loopMode": "none", "interpolation": "linear",
          "keyframes": { "times": [0, 20], "values": { "timeOfDay": [17, 20] } }
        },
        {
          // a 2 s repeating track: the tree hidden then shown, ten times per pass of the 20 s clock
          "target": { "effect": 0 },
          "duration": 2, "loopMode": "repeat", "interpolation": "step",
          "keyframes": { "times": [0, 1], "values": { "enabled": [1, 0] } }
        },
        {
          // winter dissolves in at the cut: a track, so seeking lands on the right moment of it
          "target": { "splat": 1 },
          "duration": 20, "loopMode": "none", "interpolation": "step",
          "keyframes": { "times": [0, 9], "values": { "visible": [0, 1] } }
        }
      ],
      "markers": [ { "time": 10, "actions": [ { "action": "custom", "name": "chapter-2" } ] } ],
      "on": { "interrupt": [] }
    }
  ],

  // What the viewer starts on. `camera` indexes `elements.camera`: the first live
  // camera, here the locked tour camera animation 0 moves; required when the
  // scene has a splat. `animations` start together on load; the timeline shows
  // the first controllable one.
  "start": { "camera": 1, "animations": [0] },

  // The camera annotations frame themselves with, unless one names its own.
  "annotationCamera": 0
}
```

### 2.1 Structure and references

- **Nodes** give the scene its hierarchy and nothing else: an optional `name`, `transform`, `lookAt` and `children`. As in glTF, `nodes` is a flat array and `children` lists nodes by index. A node has at most one parent, and nodes no other node lists as a child are top-level, so there can be several and no `root` field names them. (glTF lists each scene's top-level nodes because one file can hold several scenes and keep nodes outside any of them; v3 has one scene and no such nodes.) No cycles: following parents always reaches a top-level node. To reorient a whole scene, a tool wraps its top-level nodes in a new node, appended so nothing renumbers. A flat array keeps a node's index fixed when it is reparented. `lookAt: { node, roll? }` turns a node to another node anywhere in the tree: its -Z points at that node's origin, the parent's +Y up, and `roll` (degrees, default 0) then turns it about its own Z. It takes the place of the node's rotation, which it then has none of. A camera aims this way, the node looked at being something in the scene that a tool shows, moves and keys like any other (a splat's node, say, or an empty node of its own): moving either node turns the one looking. A node can't look at itself or a node below it, which turning it would move. Nodes looking at others turn in order, each after those turning a node above it or above what it looks at, so their turning mustn't loop.
- **Transforms:** `position`, `rotation` (Euler degrees, engine order) and a uniform `scale`, all optional. Non-uniform scale distorts gaussians and breaks sphere collision queries. Each format's own orientation (`(0, 0, 180)` for most, `(270, 0, 0)` for `.lcc2`, none for `.spz`, in `loadGsplat`) stays on the splat's own entity below the node; worth an explicit test.
- **Elements** are what is in the scene, grouped by type under `elements` as assets are: `splat`, `camera`, `sound`, `mesh`, `collision`, `volume`, `effect`, `annotation`. Each entry names the node that places it; effects name a volume instead. A node can carry any number of elements, so no node exists only to hold something. Elements are in their node's local space (an annotation's view, a volume's shape); a camera and an annotation are at their node's transform.
- **Element → node, not node → element.** Elements are placed instances; the shared data is the assets, used by many elements. So no rule is needed against two nodes claiming one element, adding an element touches only its own array, and `node` can be optional where placement doesn't matter (a non-spatial sound). The viewer builds one entity per node and attaches the elements that name it.
- **References are array indices, as in glTF;** there are no ids. A reference's key names its table, without exception: `"sound": 1` is `elements.sound[1]`, `"camera": 0` is `elements.camera[0]`, `"gsplat": 2` is `assets.gsplat[2]`, `"image": 0` is `assets.image[0]`. No other field reuses a table's name. Nodes, assets, elements and animations may have an optional `name`, for display and for hosts addressing them by name (§4); names need not be unique. An element without a name of its own is called what its node is, so naming the node names what's on it, and an element's own name overrides it. Deleting or reordering renumbers, so authoring tools rewrite references on save, as glTF exporters do; deleting a node also removes or re-places the elements that name it.
- **Unknown fields are ignored,** so additions are backward compatible: unknown element types, effect types, volume shapes, track target kinds, events and actions are accepted and skipped. Known ones are validated. Because unknown names otherwise fail silently, producers run the strict check before publishing (§5).
- **Validation rules** beyond field shapes: every index is a whole number in range of the table its key names; each node has at most one parent and there are no cycles; a spatial sound (one with a `distance`) has a `node`; at most one collision, upright only (§2.3); each camera is on a node of its own; an animation moves only locked cameras (§2.5), any number of them, moving the node a locked camera's node looks at moving that camera (a camera the user moves only rests facing it); a node looks at another node, not itself or one below it, their turning doesn't loop, and it then has no `rotation` (in its transform, a track or a `set`), while `roll` is only for a node that looks at another; a camera has a `focus` unless its node looks at another, then none; no two tracks of an animation write one node's `position`, a generated path writing the node its camera looks at too; a takeover is a camera the user moves, not the camera itself; a listed camera has a name; a fade transition has a duration. Assets nothing references are valid and not loaded.

### 2.2 Assets and URLs

- **Tables by data type** (`gsplat`, `image`, `audio`, `mesh`, `voxel`), not by use: an image is a skybox today and could light the scene later. A voxel asset's `url` names the `.voxel.json`, with the `.voxel.bin` beside it, or a `.voxel` bundle holding both (format v2 or v1.1, as splat-transform's voxel spec describes). Asset tables give the server one place to rewrite URLs (CloudFront for `.ply`, same-origin proxying of the skybox for Safari CORS) and to sign them later.
- **`baseUrl` plus relative URLs.** When settings are fetched, `baseUrl` defaults to the settings URL's directory, so the v3 runtime must keep that URL as resolution context. When settings are inline (server, bundled export, API), the producer sets `baseUrl` or uses absolute URLs. The viewer never guesses a base (not the page, the document's `<base>`, which the server sets to `/s/`, or the script): inline v3 settings with a relative url and no base make `createViewer` reject, naming the url and its asset, before anything loads, and make `applySettings` throw, applying nothing. A `createViewer` `baseUrl` option overrides the field. A host backing the viewer with a folder on disk serves the folder at a url that keeps its layout (Studio uses a service worker) and passes that url as `baseUrl`: the engine resolves a streamed SOG's chunk files against its `lod-meta.json` url, so `blob:` urls can't work.
- **Offline export.** The zip export is exactly the `baseUrl` + relative URLs shape. The bundled single-file HTML needs `data:` URIs as first-class `url` values (never resolved against `baseUrl`); a splat asset's `format` says how to read one. base64 adds a third and the whole file is parsed at once, so the editor should steer multi-splat or long-audio exports to the zip variant.
- **Formats are explicit.** A `gsplat` asset names its `format`: `sog`, `streamed-sog` (the `url` names the `lod-meta.json`), `ply`, `spz`, `lcc2` or `gsaf`. The viewer never infers a format from the url, as collision never infers mesh or voxel. Unknown formats are not loaded. Other tables hold one kind of data each, and images and audio identify themselves.
- **Prefetch survives.** The page fetches `contentUrl` in `<head>` before settings resolve, as today. The bootstrap keeps `contentUrl` as a prefetch hint: the viewer matches it against `assets.gsplat` by URL and reuses the fetch for that asset, and ignores it if nothing matches. It is never an asset in its own right.

### 2.3 Elements

- **`splat`:** `{ node, gsplat, visible?, transition? }`. `visible` and its transition are the one primitive for switching (one visible, others not), layers and crossfades (one hiding while another shows, each by its transition), applied per element in the gaussian modifiers, so two splats sharing an asset switch independently. Multiple unified gsplat components sort together and share the budget. Being hidden is not a residency guarantee (§8). Visibility switches splats only; annotations, sounds and volumes don't belong to a splat, and variants that switch them together are out of scope. There is no partial opacity for now; it can be added as an optional field.
- **Splat visibility.** `visible` (default true) says whether a splat shows, and `transition` how it appears: `{ type, duration, from?, softness?, distance?, grain? }`, `type` one of `fade` (the whole splat), `dissolve` (each gaussian at its own moment; with `grain`, patches that size appear together), `reveal` (it grows out from a point, its centre or the node `from`, behind a soft front `softness` wide) and `scatter` (gaussians fly in from up to `distance` away, fading in). Lengths are fractions of the splat's own size: `softness` of the farthest the front travels (default 0.2), `distance` and `grain` of the splat's radius (defaults 0.5 and 0). Absent, it is a fade over 0.5 s. Hiding plays the transition backwards, and a switch partway through turns back from where it has got to. `visible` is a value like an effect's `enabled`: `set` and tracks write it as 0 or 1 (0.5 or more visible), and a track gives the viewer the time since it last switched, so a seek or a capture shows the transition at the moment its clock is at. A hidden splat costs nothing to draw. An edit switching `visible` plays the transition too. The transitions run on the gaussian modifiers, beside the effects, on both renderers; each gaussian takes its random numbers from its centre in its file's space, so they hold as its node moves.
- **`camera`:** `{ name?, node, fov, focus?, controls?, look?, fade?, transition?, listed? }`, a shot. A camera is at its node's transform, looking down the node's -Z with +Y up, as cameras are in every engine, so the node's gizmo places it, parenting carries it, and animating the node moves it; each camera has a node of its own. `focus` is the distance ahead to the focus point, orbit's centre, in the node's units. A camera whose node looks at another (`lookAt`) aims at it, and that node is the focus point instead (`focus` then absent), so moving it turns the camera. That holds whoever moves the camera, in order each frame: what moves it decides where it is (an animation, or the user's mode within its limits, bounds and collision), then Look at decides which way it faces, and its roll. So a user orbiting circles the pivot facing the node, and flying or walking moves while facing it, their mouse-look doing nothing; a node that moves is followed. `fade` is how black the view through it is (0 clear to 1 black, default 0). One camera is live at a time and the viewer always renders through it (§2.5). `controls` say what the user may do while it's live:
  - `modes`: the camera modes offered, from `orbit`, `fly`, `walk` (default all); the user switches between them in place. The UI hides others, the API refuses them. Walk also needs collision. `modes: []` locks the camera: the user can't move it, and only a locked camera's node may be animated (validation rejects a track moving one the user moves), so limits never meet an animation.
  - `mode`: the mode it starts in, one of `modes`. Required when `modes` offers any, so nothing depends on their order. Absent, the viewer chooses: orbit when the camera is outside the splats' bounds, else walk where allowed, else fly.
  - `orbit.pitch`, `orbit.yaw`, `orbit.distance` and `orbit.pan` (default true), only with orbit among `modes`. The limits are about the view the camera arrives at, its home or an annotation's view, so one camera's limits mean the same for every view it's given: `pitch` is degrees below and above the view's elevation (kept within straight down and up), `yaw` degrees either side of its heading, `distance` factors of its distance from its focus point (`[0.5, 2]` half to double, min > 0). They map onto the engine `OrbitController`'s `pitchRange`, `yawRange` and `zoomRange` when the camera goes live; pan is viewer logic.
  - `bounds`: a volume (`elements.volume` index) keeping the point the user moves inside its shapes: orbit's focus point, so panning stays within it, and the camera in fly and walk (walk pushed only horizontally, the floor keeping the height). A point leaving the volume goes back to its surface down the slope of the volume's signed distance, so it slides along the boundary. The orbiting camera itself isn't bounded; keeping it out of geometry is collision's job. Not on a locked camera.
  - `takeover`: locked cameras only, a camera the user moves (not itself). The user's input on the locked camera (a drag, a movement key, a mode button, Reset) makes the takeover camera live, starting from where the view is, in its mode; without one, input is ignored, a pure cinematic.
  - `transition`: how the view arrives when the camera becomes live (default a cut). `{ type: 'blend', duration? }` moves the view there, the turn leading the travel and settling at the end, carrying on from the camera's speed; without a `duration` it takes longer for a longer move (1.2 to 2.4 s), and 0 is a cut. Fov and fade blend with it, and the look switches halfway. `{ type: 'fade', duration }` goes to black over the first half, cuts, and comes back over the second.
  - `listed`: offered in the viewer's camera picker, by its name (then required).
- **`sound`:** `{ node?, audio, gain, pitch?, loop, autoplay, distance? }`. A `distance` makes the sound 3D: it sits at its node (then required), moves with it and is heard from where it is, up to `distance` (node units), so a motor on an animated node is heard going by. Without one it plays flat, a backtrack. `gain` (0..1) is its loudness and `pitch` (0.25..4, default 1) its playback rate, which changes its pitch and speed together, as a motor revving; both are animatable, so sounds fade and rev with a track or a `set` action. Each sound streams from a media element through Web Audio, so a long file starts without decoding it whole. A 3D sound's panner is HRTF, and the viewer picks the falloff: `maxDistance = distance` (in world units, through its node's scale), a `linear` model (the only Web Audio model reaching silence), `refDistance` a tenth of that, `rolloffFactor: 1`; the listener is the viewer camera. `autoplay` means at the first user gesture (a pointer, key or touch); `autoplay: false` waits for `playSound`. `playSound` plays from the start; `stopSound` stops it.
- **`mesh`:** `{ node, mesh }`, a `.glb` from `assets.mesh` drawn under its node with its own materials, so it moves, turns and scales with the node, and node tracks animate it as a rigid whole. The viewer adds no lights. Its glTF animations don't play yet; when they do, they'll come as a `{ mesh }` track target, leaving the element as it is. One asset can be both drawn and the collision.
- **`collision`:** `{ node, mesh }` or `{ node, voxel, lighting? }`, the table naming the implementation (no extension sniffing). At most one entry for now. Its node's world transform may only rotate about the vertical axis, because `queryCapsule` assumes an upright capsule; a tilt means regenerating collision. A voxel file's lighting (format v2) lights the scene's meshes; `lighting: { cutoff?, max? }` expands its colours for that, since most captures are low dynamic range with their brightest colours clipped at 1: a colour's brightest channel from `cutoff` (0 to under 1, default 0.8) up rises exponentially to `max` (default 64) at 1, leaving the cutoff at the slope below it, the colour's hue kept. A `max` of 1 or less expands nothing. The sky isn't expanded.
- **`volume`:** `{ node, shapes, falloff?, on? }`, a region: the union of its `shapes` (1 to 8), each `{ node, shape, …size }` centred on its own node, in that node's space. A shape's node is a child of the volume's node (one shape to a node), so the whole region moves, rotates freely and scales (uniformly) with the volume's node, and each shape with its own. The shapes are the engine's (its primitives, collision shapes and shape gizmos): `box` with `halfExtents`; `sphere` with `radius`; `capsule`, `cylinder` and `cone` with `radius` and `height`, along the node's +Y, `height` being the whole height (a capsule's caps included, so at least twice its radius, the larger used if not; a cone's apex at `+height / 2`, its base at `-height / 2`). `falloff` (0 or more, default 0) is how far beyond the shapes its effects fade to nothing, a distance in the volume node's space, linearly by the distance from the nearest surface, so the fade is even where shapes meet; events ignore it. `on: { enter, exit, click }` runs actions (§2.6). Inside is one rule, the same for events and effects: inside any of its shapes.
- **`effect`:** `{ volume, type, enabled?, fade?, invert?, splats?, transition?, node?, …wind fields }`, `type` `hide`, `wind` or `move`, a built-in effect on the gaussians whose centres are inside the volume: at full weight from the volume's `falloff` depth inward, fading to nothing toward its surface, so nothing acts beyond the shapes and the falloff only softens. `invert` acts on those outside instead. `enabled` (default true) switches it on and off, and is a value tracks and `set` write; `fade` (seconds, default 0) is how long it takes to come on or go off when switched, its strength easing between (smoothly, so a hide fades its gaussians and a cut opens), while loading or editing a document switches nothing and applies at once; `splats` limits it to some splats. One volume can drive several effects, applied in document order. Types: `hide` fades the gaussians out (at full weight, entirely); switching it cuts. A type's own values are fields beside these; unknown fields are ignored, so new types and values are additive. A viewer applies the first 16 effects.
- **Hide transitions.** A `hide` effect's `transition` (`{ type, softness?, distance?, grain? }`, default a fade) plays a splat transition through space instead of time: the volume's falloff is where it happens, from shown at its surface to gone at the falloff's depth inside. `fade` fades the gaussians, `dissolve` takes each at its own place in the falloff (with `grain`, patches that size), `reveal` puts a soft edge `softness` wide in it, and `scatter` blows them up to `distance` away as it reaches them. Lengths are shares of the falloff (`softness` 0 to 1, default 0.2; `distance` default 1; `grain` default 0), so with no falloff each is a hard cut. Moving or growing the volume plays the transition across what it passes. Every weight is taken where a gaussian was before anything moved it. `cut` (`{ type: 'cut', color?, glow?, width? }`) instead cuts through the gaussians exactly at the volume's surface, pixel by pixel, the falloff unused, with a rim glowing along the cut: `color` (default `[1, 0.7, 0.3]`), brightened by `glow` (default 1; above 1 for bloom to catch it), `width` screen pixels wide (default 2; 0 for none). A gaussian wholly inside goes by the effect's strength; one crossing the surface is cut in the fragment stage, each pixel rebuilding its place from its depth, so a cut is exact on the splat's own surfaces (a building's walls); seen face-on, a cut face shows the rim across it, every gaussian there being at the surface. A trigger volume whose `enter` and `exit` `set` a cut's `enabled`, with a `fade`, opens it as the camera comes near: SuperSplat's peek. The stochastic renderer cuts each gaussian by its centre, without the rim, for now.
- **Move.** A `move` effect carries the gaussians in its volume as its `node` moves from where it rests (its `transform`): with the node at rest nothing moves; moved up and turned, the gaussians go up and turn about the node's origin, the pivot (a door's on its hinge). So a node track or a `set` on the node moves them, and the volume's falloff bends them, gaussians near its surface going part of the way. The node's scale is ignored, and without a node nothing moves. The sorted renderer orders gaussians by where they were before an effect moved them, as for wind and scatter, so a large move through other gaussians can sort wrongly where they overlap; the stochastic renderer doesn't sort. Studio's Add effect › Move gives a move a pivot of its own, a node "Pivot" under the volume's node.
- **Wind.** A `wind` effect sways the gaussians in its volume and rocks them as leaves, over time, fading out over the falloff (ported from the SuperSplat editor's wind modifier). The sway runs downwind, growing toward the top of the volume (the base and top of whichever of its shapes is nearest), its gusts travelling downwind; leaves are cells of `leafSize` whose gaussians rock together about a pivot of their own, turning as they go. Its fields: `strength` (sway distance at the top, in the volume node's units, default 0.02), `speed` (sways per second, 0.5), `direction` (degrees around the world's up axis from +X, 0), `gust` (0 to 1, 0.5), `flutter` (degrees each leaf rocks, 12; 0 for no leaves), `flutterSpeed` (rocks per second, 1.5) and `leafSize` (node units, 0.05). Its motion comes from each gaussian's place alone, so it costs no per-gaussian data; while one blows the viewer renders every frame, and switched off it stops. Wind runs on the viewer's own clock, so captures of it aren't repeatable yet. While editing, an authoring tool can let only some effects play (`setPlayingEffects`): the others that move over time rest, their gaussians in place; effects that don't move over time always show, and play mode plays them all. Studio plays a wind only while its volume or the effect is selected, and every effect in Preview.
- **`annotation`:** `{ node, title, text, camera?, view?, on? }`. It is at the origin of `node`, a node of its own, so the node's transform places it and turns its view: moving the node carries the annotation and its view together, turning it swings the view around it. Its camera frames it: an `elements.camera` index of its own in `camera`, else the scene's `annotationCamera`, else the live camera. `view: { position, target, fov? }`, in the node's space, is where that camera arrives instead of its home: its eye, the point it looks at and orbits, and its fov (absent: the camera's). Annotations share the scene's annotation camera and its settings (look, transition, modes, orbit limits), each seen from its own view, so fifty annotations are one camera to edit; one that needs different settings names a camera of its own. A `view` needs a camera that isn't locked; framed by the live camera, the camera flies to the view where the visitor moves it, and without a view stays where it is. The camera's orbit limits apply about the view, and Reset still returns to the camera's home; another camera going live leaves the view behind. Its `title` and `text` are plain text; a host can show content of its own in the panel instead, links among it (§4). Selecting an annotation makes its camera live, as `setCamera` does (with no camera to fly, a locked live camera say, it shows the annotation in place), and runs `on.select`. The annotation API keeps addressing by index (`selectAnnotation(index)`, as released in 1.43.x), and also by name (§4).

### 2.4 Rendering and background

- **`rendering`:** `highPrecisionRendering` and `fog`: how the whole scene renders, whatever camera it is seen through.
- **`looks`:** `{ name?, tonemapping, postEffects }` (`postEffects` as v2's `postEffectSettings`), presets cameras share, at least one. A camera's `look` indexes them (default 0), and the frame shows the look of the camera the view is through: the live camera; while an authoring tool edits, the camera it says it looks through, else the start camera. A document has `CameraFrame` on when any of its looks has a post effect on, whichever camera is shown, so moving between cameras never rebuilds it; tone mapping and the effects' values change in place. Shared, so changing bloom doesn't mean editing every camera; fade and fov stay per camera.
- **`fog`:** `{ enabled?, color, distance }`: an exponential fog, shown unless `enabled` is false (switched off, it keeps its settings, as the post effects do) that is 95% opaque at `distance` world units (density `3 / distance`). It depends on nothing else, so adding or moving splats never changes existing fog; tools can suggest a starting distance from the scene's size. Splats are fogged per splat in `gsplatOutputVS`. The `CameraFrame` path's pass-through override of that chunk must apply fog itself (decode, `addFog`, re-encode); the stochastic compose pass needs a check that it passes linear view depth. The sky is not fogged, so tools should suggest a horizon-matching fog colour.
- **`background`:** `color` plus an optional `skybox`. Both skybox types take `rotation` (degrees about the vertical axis, relative to the world), `brightness` and `contrast`.
  - Contrast `k` is a power curve about linear mid grey, `0.18 × (c / 0.18)^k` per channel, applied to the sky's linear colour before tonemapping, for both types (the engine has neither, so the viewer patches `skyboxPS` and the dynamic sky's shader). Mid grey stays put; above 1, darker parts darken and brighter ones brighten, bright skies included.
  - `{ type: 'image', image }`: `scene.skyboxRotation` and `scene.skyboxIntensity`.
  - `{ type: 'dynamic', timeOfDay?, clouds?, cloudCoverage? }`: the engine's `DynamicSkyEffect`. `timeOfDay` (0–24, hours) places the sun on a fixed arc: azimuth `timeOfDay / 24 × 360 − 180` degrees and elevation `60 × sin((timeOfDay − 6) / 12 × π)` degrees, so it rises due east at 6, is highest (60°) due south at 12, sets due west at 18, and is as far below the horizon at midnight. `rotation` turns the whole sky, sun included, so the arc needs no heading of its own. `clouds` is `none`, `flat` or `volumetric`; brightness maps to `luminance`.

### 2.5 Animations

- **A track is self-contained:** `{ target, duration, loopMode, interpolation, smoothness?, keyframes: { times, values } }`. Its `duration` (seconds), `loopMode` (`none`, `repeat`, `pingpong`) and `interpolation` define its whole curve, so it means the same in any animation and can be copied between them. Keyframe times lie within `duration`. `repeat` builds a looping spline over `duration` (as `CubicSpline.fromPointsLooping` does today), so a 2 s repeating track plays ten times in a 20 s animation.
- **An animation** groups tracks on one clock: `{ name?, duration, loopMode, frameRate?, tracks, markers?, on? }`. `duration` and `loopMode` drive the clock and are required, like a track's: nothing is inferred from the tracks or their order, and tools write them (usually the main track's). No two tracks in an animation write the same value on the same target, since they start together and couldn't be ordered. It is one level deep: no clips placed on a timeline, no nesting, no offsets.
- **How the loops combine,** in two steps. The animation's clock turns elapsed time into clock time within its `duration`: `none` stops at the end, `repeat` wraps to 0, `pingpong` runs forward then backward. Each track then turns clock time into its own time within its `duration`: `none` holds the last value, `repeat` wraps, `pingpong` bounces. When a track's duration and loop mode match the clock's, the two steps act as one loop, which is what the default gives. Mixed combinations are defined but are the author's choice: a 5 s `none` track in a 20 s `pingpong` animation plays over the first 5 s, holds, and on the way back holds until the clock returns to 5 s, then plays backward.
- **All times are in seconds,** as in glTF: keyframe times, durations and marker times alike. An animation's optional `frameRate` (frames a second, positive) is the grid its keys were authored on, for editors to show and snap frames on; playback ignores it, and without it editors use 30. Video export samples the animation at its own frame rate.
- **Targets:** `{ camera }`, `{ splat }`, `{ sound }`, `{ effect }`, `{ node }`, or `{ setting: path }` for a scene-wide section (`background.skybox`, `rendering.fog`), the equivalent of glTF's `KHR_animation_pointer`.
- **Values** are named relative to the target: `fov` and `fade` on a camera, which moves with its node; `visible` (0 or 1, 0.5 or more visible) on a splat (timelapses are visible tracks) and `time` on an animated (GSAF) splat; `gain` and `pitch` on a sound; `enabled` on an effect (0 or 1, 0.5 or more on); `position` (3), `rotation` (3, Euler degrees, as its `transform`'s) and `scale` (1, uniform) on a node, in its parent's space, in place of its `transform`, so everything on it and below it moves with it (splats and meshes, cameras, annotations, sounds), and `roll` (1, degrees) on a node that looks at another, in place of its `lookAt.roll`. A camera tour keys the `position` of the node it looks at, its parent, and its own node's `position` relative to that, which frames more steadily than rotation keys and is how v2 tours play; numeric settings such as `timeOfDay`, `cloudCoverage` and fog `distance`. Rotation keys are Euler degrees, as a node's `transform` keeps them, and each angle is interpolated on its own, as far as the keys say: 0 to 360 is one turn, 0 to 720 two, which quaternion keys can't say. A `set` of `rotation` turns from the angles last written, else the node's `transform`'s.
- **`interpolation`:** `step`, `linear` or `spline`, required on every track (`smoothness`, default 1, for spline). `step` is now implemented; v2 validated it but always played spline.
- **Generated paths:** a track can be a camera path the viewer makes in place of keys: `{ target: { node }, generate, duration, loopMode }`, on the node of a locked camera that looks at another. The viewer makes it as it applies the document, from where the two nodes rest (the node looked at carried into the camera node's space): `rotate` orbits the node looked at, `figure8` traces a small figure 8 about the camera, and `auto` chooses as v1.44.0 did for a scene with no animation: `rotate` when the camera rests outside the splats' bounds (world space, edges inside), else `figure8`. It writes the `position` of the camera's node alone, going round once per its `duration`, which its `loopMode` maps the clock onto as a keyed track's does; the node looked at is free to rest or be keyed (a tour's camera is its child, so the path is about it and moves, turns and scales with it). It sits beside keyed tracks on other values, a camera's `fov` or `fade` say. Because the path is the viewer's, a change to how it's made reaches every document asking for one; a tool that wants to edit the path converts it to keys (`generatedTrack` in `/authoring` makes the track).
- **Cuts:** times are non-decreasing, and two keys at the same time are an instant jump: on a camera's node, the first key ends one shot and the second starts the next, and the viewer splits the curve there. At most two keys share a time, with a key before and after.
- **Fade:** a camera's `fade` (0 clear, 1 black) is a post effect, applied last in the frame's compose, after tone mapping and the other effects, so captures and video include it. It darkens as a camera does rather than evenly: each pixel's luminance goes to `L × (1 − fade/2) − fade/2`, its colour scaled with it, so shadows reach black first and highlights last, keeping their hue. A document that fades a camera anywhere (a camera's own `fade` above 0, a fade track, or a `set` of one) has post-processing on for it, as the dynamic sky does; one that doesn't pays nothing. Post-processing has no XR path, so an XR session shows no fade. The frame shows the fade of the live camera, eased from the fade before when a camera becomes live, and a fade transition darkens it further (whichever is darker); a document with a fade transition has post-processing on too. A camera's own `fade` is where it rests; tracks and `set` change it and it comes back when they stop. A fade through black around a cut is a fade track beside the node track; a start from black is a start camera with `fade: 1` and a `set` (or a track) taking it to 0.
- **One writer per value.** Each value (a splat's `visible`, a sound's `gain`, a node's position) has one writer at a time: the last to start, whether an animation or a `set`. A new writer silences the previous one on that value only: an animation silenced on a value stays silent there until it is restarted, while its other tracks play on. A `set` holds its final value; stopping an animation leaves its values where they are.
- **Seeking** samples the animation's tracks at the new time and applies only the values it still writes; values another writer has taken stay with that writer, and restarting the animation takes them back. Markers fire only when playback passes them (one at 0 as the animation starts from its beginning, on every loop of a repeating clock, and going out and coming back on a pingpong one), never when seeking or jumping past them, so state that must be right after a seek belongs in a track (a splat shown) and markers carry one-off events (a sound cue, a host notification).
- **The timeline.** Each animation is `controllable` or not. Controllable animations are listed by `name` in the built-in timeline's dropdown; the timeline's controls (play, pause, seek, and the playback API's `seek`, `animationPaused`, `animationTime`) act only on the selected one, and selecting one starts or stops nothing. Others run in the background, controlled only through events and the API, so an ambient loop never takes the controls. The first selection is the first controllable animation that starts, else the first controllable one, so the animations' order chooses it; when an event starts a controllable animation, the timeline selects it, since the user just asked for it. The dropdown shows only when there is more than one controllable animation.
- **The view.** An animation moving a camera's node (its `position`, `rotation` or `roll`), or the `position` of the node it looks at, moves that camera, and the displayed view follows it while that camera is live; playing it never makes the camera live. An animation can move any number of cameras, each seen moving while it's live, so a tour can cut between shots with markers running `setCamera`. Of the animations moving the live camera, the last started drives its view. The view is at the camera's node, looking at the node its node looks at (else its focus point) and turned by its roll, with the camera's `fov` as tracks or `set` leave it. When the user takes the camera, only the animation driving the view pauses, controllable or not, and its `interrupt` event fires; everything else keeps playing. Play or scrubbing from a camera the user moves goes back to the locked camera the view last left, when the timeline's animation moves it or moves no camera, else to the first camera the timeline's animation moves; the animation resumes from its pose at that time.
- **Animated splats (GSAF)** are driven by a `time` track on the splat: seconds into its sequence, with the frame due at that time shown (frames aren't interpolated). A linear 0 → D track over D seconds plays the sequence at its natural speed; other keys give slow motion, holds or eases. With no `time` track a sequence shows its first frame: there is no hidden clock. A sequence synced to a camera tour is a `time` track in the tour's animation; an independent one is its own animation, controllable or not. Forward playback is cheap, but the decoder replays from the last keyframe to go back, so `pingpong`, reverse keys and backward seeks cost heavy decoding; tools should warn. On WebGL a sequence shows its first frame only, as today.
- **The live camera.** One camera is live, and the view is always through it: a locked camera's view follows its node; one the user moves starts at its home (its node's transform) in its `mode`, Reset returning there. `start.camera` is live first: to open on a tour, start on its locked camera. Only `setCamera`, the camera picker, selecting an annotation with a camera, a takeover, and the visitor's Play or scrubbing on the timeline (below) make a camera live, arriving by its `transition`; an animation never does, so an event showing a tour runs `setCamera` with its `playAnimation`. Entering a locked camera resumes the animation moving it: the timeline's when it does, else the last started that does. `setCamera` (and the picker) of the camera already live, or fading in, changes nothing: no transition, and the view stays where the user put it, so an event that switches to a camera doesn't replay its arrival once the user is already there. An animation moving a camera's node drives the view only while that camera is live: making another camera live pauses it and fires its `interrupt`.
- **Takeover and back.** The user's input on a locked camera with a `takeover` makes the takeover camera live from where the view is, in its mode (or the mode the user picked), with the quick blend of a mode switch (1 s, easing out), which also lifts a fade; the animation pauses and fires `interrupt`. Play, Space or scrubbing the timeline's animation from a camera the user moves makes the locked camera the view left live again (as the view above says) with the same blend, as v1.44.0 returned to its animation, and the animation resumes from where it paused. Limits apply to the user from where the takeover starts, the first input bringing the camera within them. A locked camera without a takeover takes no input but Play and Pause; the mode buttons show the takeover camera's modes, or none.

### 2.6 Events and actions

Sources run action lists from an `on` map, in order. All declarative, no scripting.

| Source | Events |
| --- | --- |
| `elements.volume[i]` | `enter`, `exit` (the viewer camera in any mode; `enter` fires on the first frame if it starts inside), `click` (the click's pick point lands inside the volume) |
| `elements.annotation[i]` | `select`, `deselect` |
| `animations[i]` | `end`, `interrupt`, and `markers: [{ time, actions }]` (seconds) |

| Action | Parameters |
| --- | --- |
| `playAnimation`, `stopAnimation` | `animation`; playing a controllable animation selects it in the timeline |
| `playSound`, `stopSound` | `sound` |
| `set` | `target` (as a track's), `values`, optional `duration` (seconds) to move there |
| `setCamera` | `camera`: makes it live, arriving by its transition; nothing if it's already live |
| `selectAnnotation` | `annotation` |
| `openScene` | `scene`: another scene's id, resolved by the host |
| `custom` | `name`: notifies the host only |

- **`set`** changes any value a track can animate, using the same targets and value names: `{ "action": "set", "target": { "node": 1 }, "values": { "scale": 2 }, "duration": 0.5 }`. A single-number value is a number, a multi-number value an array. Splat switches (`visible`, which plays the splat's transition), sound fades, switching effects and settings such as `timeOfDay` all go through it. It is the newest writer of each value it names (§2.5), so an animation writing one stops until it restarts, and with a `duration` it moves linearly from the value shown (a node's rotation the shorter way); an effect's `enabled` and a splat's `visible` switch at once, whatever the `duration`.
- **Sequencing** is markers on an animation's clock and `on.end` chaining; there are no delays or scripts.
- **Links are the host's.** The format holds no URLs. `openScene` names a scene by id and the viewer only reports it, as the `action` event, for the host to follow. An annotation's text is plain text: a host that wants links in it (superspl.at turning scene addresses into scene links, say) renders the panel's content itself with the `annotationContent` option (§4), deciding which links there are and what following one does. So the URL format, which links are allowed and navigation all stay the host's, and there are no external URLs in the format to police.
- **Camera ownership:** a `select` or volume action takes the camera only by `setCamera`; playing a camera animation alone moves its camera unseen. Tools should pair the two when they set up a tour.
- **Growth, each step additive:** more sources (timers, proximity, scene `on.start`, reserved); more actions (`setCameraMode`); then named flags with an optional `when` condition. Loops, expressions and scripting stay out; hosts take over through the API.

### 2.7 Start and dropped fields

- **`annotationCamera`:** an `elements.camera` index, the camera annotations frame themselves with unless one names its own `camera`: its look, transition, modes and limits are every annotation's. Absent, the live camera frames annotations without a camera of their own, so they need no setup.
- **`start`:** `{ camera?, animations? }`. `camera` indexes `elements.camera`; `animations` lists the animations started together on load (order doesn't matter), each run as a `playAnimation` action. The timeline shows first the first controllable animation that starts (the lowest index), else the first controllable one, so reordering the animations chooses it, and the timeline is hidden only in a scene with no controllable animation. The start camera is the first live camera; a start animation moving a camera doesn't change it. `start` applies when the experience starts: on load, and when an authoring tool plays. A live edit to it changes nothing on screen until the next start. `camera` is required when the scene has a splat, so the opening view never depends on the splats' bounds; only an empty scene has none.
- **Dropped:** `startMode` (`'annotation'` was inert), `annotations[].extras`, the `initial` wrapper on poses, the dead `background.skyboxUrl`, `soundUrl` (one published scene used it, by hand), and `hasStartPose`, which becomes web-editor document metadata.

### 2.8 Behaviour examples

These pin down how the rules above combine; each becomes a runtime test.

- **Visibility-only timelapse.** `animations[0]` has visible tracks on four splats and no camera track; it is controllable and in `start.animations`. The timeline shows it and seeking scrubs through the seasons, while the user orbits freely within the live camera's limits. Dragging doesn't pause it and nothing fires `interrupt`, because it never had the view.
- **Tour interrupted by navigation.** A controllable tour, started and selected at load, moves the locked camera "Tour", which hands over to camera 0. The user drags: camera 0 becomes live from where the view is, the tour pauses, `interrupt` fires, and the user orbits under camera 0's limits, the first input bringing the camera within them; a fade on the tour lifts with the handover, so nobody flies a faded camera. Play resumes the tour from where it paused, the view returning to the tour's pose at that time. As in v1.44.0, an animation driving the view moves only while its camera is live: an interrupt, a mode key or an annotation freezes it without pausing the timeline (`animationPaused` stays false), and Play or Space from another camera returns to it, playing.
- **Tour beside an independent sequence.** A controllable tour and a controllable GSAF walk cycle (its own animation, a `time` track) both start at load, with the tour selected. Dragging pauses only the tour; the walk keeps going. Choosing the walk in the dropdown makes the controls act on it; choosing the tour again and pressing play resumes the tour and takes the view back. Had the walk's `time` track been in the tour's animation, they would share one clock, one timeline entry and one pause.
- **A volume event overriding an animated value.** A playing animation's track writes splat 1's `visible`. A volume's `enter` runs `set` visible 0: the `set` is the newer writer, so the splat hides by its transition and stays hidden, and the animation's visible track stays silent on that value until the animation is restarted, while its other tracks play on. `exit` running `set` visible 1 doesn't revive the track either.
- **Deleting an element during playback.** Studio deletes `elements.splat[0]` while an animation with tracks on splats 0 and 1 plays. Studio rewrites references: the splat 0 track goes, and the splat 1 track now targets splat 0. `applySettings` sees the splat array and the animation change. The deleted splat's entity goes; the old splat 1, now at index 0, keeps its cached data but its runtime state (a visibility set at runtime) resets. Editing the animation is a property edit, so it keeps playing at its current time with its rewritten tracks.

## 3. Migration from v2

**A migrated v1 or v2 scene replays exactly as viewer v1.44.0 (what superspl.at serves today) showed it**: the same camera path frame by frame, the same response to input, the same timeline and the same look. Where v1.44.0's behaviour and anything else in this spec disagree, v1.44.0 wins for migrated scenes. A parity harness checks this against published scenes (see the hand-over notes).

Mechanical and deterministic; v2 indices stay v3 indices. One top-level node with an identity transform holds everything, so world-space positions are unchanged and the scene has a node to reorient it by; each camera is on a child node of its own. Every asset table has at most one entry, at index 0. Every v2 document stays loadable. Migration needs more than the v2 object, so `importSettings` takes an optional second argument; the output depends only on the document and these inputs:

- the bootstrap's asset URLs (content, skybox, collision), which v2 kept outside the settings. They go into the migrated document as given and resolve against the page, as v1.44.0 resolved them, not against the settings' directory;
- for an animated GSAF, its sequence's duration, from the sequence's header;
- the splat's **bounds** in world space (its aabb through the entity transform its format gets). v1.44.0 used them to place a camera when the document had none and to make up an animation when none was started, so the viewer loads the splat, then migrates again with them before the first frame. Without them (before load), migration leaves those two out.

| v2 | v3 |
| --- | --- |
| `tonemapping`, `highPrecisionRendering`, `postEffectSettings` | `looks[0]`, named `Default`, with `tonemapping` and `postEffects`, which every camera takes; `rendering.highPrecisionRendering`. `tonemapping: 'none'` becomes `'linear'`, which renders the same (the viewer's exposure is 1), so v3 has no `none` |
| bootstrap `skyboxUrl` | `assets.image[0]` + `background.skybox: { type: 'image', image: 0 }` |
| bootstrap `contentUrl` | `assets.gsplat[0]`, its `format` read from the url's extension (the only place a format is inferred, once, at migration): `lod-meta.json` is streamed SOG, any other `.json` or `.sog` is SOG, then `.ply`, `.spz`, `.lcc2`, `.gsaf`, the formats v1.44.0 loads. Plus `elements.splat[0]` on node 0 |
| an animated GSAF `contentUrl` | as above, plus a controllable animation named `Sequence` with a linear, repeating `time` track over the sequence's duration, in `start.animations`. The duration is in the GSAF file, not the settings, so the viewer reads the sequence's header (which it loads first anyway) and passes the duration to migration. No backfill: producers can't write v3 before a viewer that reads it has shipped, so a backfill would leave these scenes on their first frame in between. GSAF is a preview with two or three published scenes |
| bootstrap `collisionUrl` | `assets.mesh[0]` (`.glb`) or `assets.voxel[0]` + `elements.collision[0]` on node 0 |
| `cameras[i].initial` | `elements.camera[i]` on node `i + 1`, a child of node 0: the node at `position`, turned to look at `target`; the camera keeps `fov`, with `focus` the distance to `target`. Camera 0's node is named `Camera` when there is a Tour. Every mode, unlimited, as v2 |
| any camera animation (`animTracks`, or the made-up one below) | a locked camera after the v2 cameras, on a node of its own named `Tour` looking at the node after it, `Tour target` (v2's target), which is its parent, under node 0, `controls: { modes: [], takeover: 0 }`, the two resting at camera 0's pose for the made-up animation (the Tour relative to its parent), else at the first key of the animation that starts (else of the first track); every camera animation moves it, and `start.camera` is the Tour when one starts. The takeover starts where the view is, as v1.44.0's did, and Play returns to the Tour with the same blend v1.44.0 returned to its animation with |
| `annotations[i]` | `elements.annotation[i]`, minus `extras`, on a node of its own at its `position`, under a node `Annotations` under node 0. Every annotation shares one camera after the Tour, the scene's `annotationCamera`, on a node `Camera` under `Annotations` at camera 0's pose and fov (the first annotation's view without cameras), `controls: { mode: 'orbit' }`, `transition: { type: 'blend' }`; each has a `view` in its node's space: `camera.initial`'s position, looking and orbiting at the annotation's depth along the view (the authored `target` when the annotation is behind it), with its `fov` where it isn't the camera's. Selecting it moves the view as v1.44.0 did, and Reset returns to camera 0's pose, as v1.44.0's did |
| `animTracks[i]` | animation `i`, named after the track, with three tracks keeping `duration`, `loopMode`, `smoothness` and the keys: one on `Tour target` with `position` (v2's `target`), one on the Tour's node with `position` less the target's at each key (relative to its parent; a spline is linear in its keys, so this plays v2's position exactly), one on the Tour with `fov` (each value is its own curve, so three tracks play as v2's one), with keyframe times converted from frames to seconds (`time / frameRate`) and the animation keeping v2's `frameRate`, so editors snap on the grid the keys were authored on; `interpolation: 'spline'`, as v2 played. v2's `duration` is already in seconds; when a repeating track's last key falls exactly on it, v1.44.0 builds its looping spline over one extra **second** (only the end tangents change), so migration adds 1 to the track's `duration` (the spline's period). The animation gets v2's `duration` (the clock, which wraps there in v2) and `loopMode`, so playback is unchanged. Only the animation v1.44.0 plays is controllable; the others stay in the document with `controllable: false`, so the timeline lists just that one, as v1.44.0 did |
| `cameras[0]` implicit home view | `start.camera: 0` (the Tour when an animation starts). With no v2 camera, camera 0 is v1.44.0's framing camera: looking at the bounds' centre from direction (2, 1, 2), at `|halfExtents| / sin(fov / 2)`, fov 85. Without the bounds, the first key of the first track places it |
| `startMode: 'animTrack'` with tracks | `start.animations: [0]`, the only controllable animation, so the timeline shows it |
| any other `startMode` (`'default'`, `'annotation'`, missing), or `'animTrack'` with no tracks | v1.44.0 animated every scene from its first frame: an animation `Idle` is added after the authored ones, started and on the timeline, `duration: 20`, `loopMode: 'repeat'`, with one generated track on the Tour's node: `generate: 'auto'`, `duration: 20`, `loopMode: 'repeat'`. The viewer makes the path as it loads, as v1.44.0 did: from a camera outside the bounds (edges inside) 12 keys over 20 s circling the target (the Tour target) clockwise, radius `max(horizontal distance, 0.3 × distance)`, height kept; otherwise 24 keys over 20 s tracing a figure 8, 1 world unit wide, in the camera's horizontal frame. Both repeat, smoothness 1, fixed target and fov (`create-rotate-track.ts`, `create-figure8-track.ts`). Migration doesn't need the bounds for it |
| GSAF content | no camera animation starts, still or animated (v1.44.0 never animated the camera of GSAF content) |

## 4. Runtime and API

v3 builds on `createViewer` and `ViewerHandle` (#301) and the shared control API, where the built-in UI and hosts use the same commands and state (#302).

- **`applySettings(next)`** is the runtime: it compares `next` with the last applied settings and updates what changed. Startup calls it once, so loading and live editing share one path. Scene-wide sections re-apply whole; nodes and each element array are compared by index; hosts produce immutable updates, so "changed" is a reference check. Per-section setters sit underneath and are public where needed (`setSplatOpacity`).
- **Splats are cached by asset URL,** so renumbering or rebuilding an entity never reloads a splat's data. That keeps data, not runtime state; the next rule covers state.
- **What live edits keep.** Editing a property keeps runtime state: playback, selection, which volumes the camera is in, and values set at runtime. Editing an authored value re-applies that value only, so changing an annotation's title doesn't reset a sound fade, while switching a splat's `visible` plays its transition. Adding, removing or reordering entries resets the runtime state of the entries whose index changed: a removed animation stops, and the selection clears if its annotation goes.
- **Telling moves from edits.** Comparing entries by index can't tell a swap from two edits, so `applySettings(next, { remap })` takes an optional map from old to new index for each table, which Studio builds from its internal ids. Without one the rule is deliberately coarse: when a table's length changes, every entry in it resets its runtime state; otherwise changes are property edits. The saved format still has no ids.
- **Authoring tools keep their own state** and pass v3 to `applySettings`. Studio's state can be the v3 document plus a side table of internal ids (for selection and undo across renumbering) and editor metadata.
- **API additions:** `setSplatOpacity(i, o)`, `splats`, `playAnimation(i)`, `runActions(list)`, `animations` (each with its `controllable` flag and whether it is playing), `timelineAnimation` (reports and sets the timeline's selection, which `seek`, `animationPaused` and `animationTime` follow), and `events` reporting every event (`event`, with its source and name) and action (`action`, with its source, null for `runActions`), including `custom`.
- **Hosts can address by name.** Methods taking an index (`playAnimation`, `selectAnnotation`, `setCamera` and so on) also accept a `name`. A name must match exactly one entry in its table; no match, or more than one, is an error reported to the host, never a guess. A host page then survives an author reordering and republishing, as long as the names it uses stay unique. The format itself stays index-only.
- **`/authoring` subpath**, never loaded by the published page: view pose get/set, `pick(x, y)`, raw-buffer and full-detail frame capture, gizmo helpers.
  - **Edit and play.** `setMode(viewer, 'edit' | 'play')`. Editing, the tool places the view (`setEditView`, with a radius the clipping planes keep in view for its widgets), every animation stops with the document's values back, and the built-in controls, sound and visitor input are off. The annotations' hotspots show, and selecting one (the visitor's click on a hotspot, or the tool's `selectAnnotation`) shows its panel without moving the view, so the tool can mirror its selection through `selectedAnnotation:changed`. Playing starts the experience over as a visitor gets it: the start animations from 0, the start camera live (or the camera one of them moves), the controls. One viewer, one graphics device and the loaded splats serve both, so playing reloads nothing.
  - **Drawing widgets.** `getEditorScene(viewer)` gives the camera entity that renders the view, each node's entity (updated in place as nodes change), a node-to-world transform and each splat element's entity once loaded (for its bounds), so a tool draws with the viewer's engine on a layer of its own. `sampleTrack(track, times)` evaluates a track as the viewer plays it, for drawing a camera's path.
  - **Previewing an animation.** `previewAnimation(viewer, index | null, time)` shows one animation at a time on its clock while editing, for a tool's timeline: every value it writes (node transforms, splat opacities and sequence times, the sky, the fog, camera fades, whether effects act, and later gain), whatever would own them while playing. The tool places the view, and samples a camera's node with `sampleTrack`; a camera's fade shows only while the tool says it looks through that camera (`previewAnimation(viewer, index, time, through)`, or `setViewThrough(viewer, camera)` outside a preview, which also shows that camera's look; otherwise the frame shows the start camera's look); `loopTime(time, duration, loopMode)` maps a clock as the viewer does. `null`, an edit to the animations and playing put the document's values back. `getSplatSequence(viewer, splat)` gives a loaded gsaf sequence's length and frame rate (null for a splat with one frame or none), for laying out its `time` track, and for an import migrating with `gsafDuration`.
  - **Picking.** `pick(viewer, x, y)` gives the world point of the splats under a point of the view (0 to 1 across and down), found as the visitor's double-click finds it, or null where there are none. While editing it picks from the view the tool placed.
- **Host options for deep links and annotation content.** `start: { camera?, annotation? }` starts the experience at a camera, by name, or at an annotation, by title (selected, its camera at its view), in place of the document's start camera; start animations moving a camera then don't play. A host reads its own url for it, so the viewer has no url format of its own. `annotationContent(index)` gives an annotation's panel the host's html or node in place of its title and text, inserted as it is (the host sanitises what users wrote); the panel takes pointer input for its links and buttons, and scrolls when taller than the view. `renderViewerHtml`'s bootstrap carries both as data: `start`, and `annotationHtml`, html per annotation index.

Runtime implications:

- **Loads, readiness, progress:** per-asset entities with cancellation and teardown (keep #301's guarantees); define which assets gate `loaded`, how hidden splats participate, what captures wait for, and an aggregate progress.
- **Scene bounds** are the union of all splats in world space, hidden ones included, recomputed when a splat loads or goes or its node moves.
- **Several splats (phase 6, built):** every `elements.splat` entry loads as its own entity under its node, shown as its visibility says; a file several entries show is loaded once and freed with the last. The reveal waits for every splat the document opens with (one that fails is left out; with none, the scene doesn't reveal), and the loading bar averages their downloads. `applySettings` loads an added splat, removes a removed one's and reloads one whose asset changed. Visible and `time` tracks drive the splat they target. At most one animated sequence (gsaf) is meant per scene for now. An object experience in XR grabs the first splat.
- **Collision queries** go through the inverse of its node's world transform.
- **Today's fixed state becomes re-applicable:** the `CameraManager` closure (start camera, track), skybox load, annotations and orbit limits (hardcoded in `orbit-controller.ts`).
- **Dynamic sky:** needs `CameraFrame` even with post effects off, as the camera fade does. The viewer holds clouds still (`windSpeed: 0`) so on-demand rendering and captures stay deterministic, leaves haze off (it leaves splats unfogged), lowers volumetric cloud quality on weak devices, and falls back to flat clouds or the baked `envAtlas` in XR.
- **Effects render continuously** while visible, with per-gaussian work in the work-buffer modifier. That is their main cost: the quality module must be able to reduce or disable them. Effect time comes from the capture clock during captures.
- **Volume events are cheap:** a point-in-volume test when the camera moves, and one for a click's pick point.

## 5. Schema ownership and version skew

- The viewer owns the schema; `splat-transform`, the editor and the monorepo import it. Validators stay hand-written asserts, not zod; the monorepo keeps its zod validator for itemised errors.
- **Limits are a separate, opt-in pass** (`validateSettings(x, { limits: true })`); shape validation accepts everything ever published. v3 adds limits on nodes and depth, splats, sounds, volumes, effects (and gaussians in effect volumes) and actions per list.
- **The viewer reads v3 before any producer writes it.** It keeps reading v2 indefinitely through migration. There is no v3 → v2 down-conversion: a producer writing v3 for an older bundled viewer must fail loudly. Shape validation ignores unknown names, so on its own it can't catch a newer feature: producers also run the strict check (`validateSettings(x, { strict: true })`) against the target viewer's schema, which rejects any element type, effect type, volume shape, target, value, event or action that viewer doesn't support. `writeHtml` already validates against the bundled schema and adds `strict`. Exports record the viewer and settings versions.
- `ExperienceSettings` becomes the v3 type, with `ExperienceSettingsV2`/`V3` aliases for producers still writing v2.

## 6. Phasing

Prerequisites: the shared control API (phase 3c) completes; the React binding is optional and not a prerequisite.

| # | Change |
| --- | --- |
| 5 | v3 schema, migration and `applySettings`, single splat: assets, `baseUrl`, rendering with fog, skybox (image and dynamic), nodes, elements without volumes, animations (with `time` tracks for GSAF), controllable animations and the timeline dropdown, `start`. Bootstrap URLs demoted to overrides |
| 5b | Live editing of every section, `/authoring` |
| 6 | Multiple splats: union bounds, aggregated progress, add/remove through `applySettings`; editor authoring and export land together. Built, except export |
| 7 | Runtime splat opacity through the work-buffer modifier; measure cost and quality |
| 8 | 3D and multiple sounds. Built |
| 9 | Events: volumes and their events, annotation and animation events, markers, actions, host hooks |
| 10 | Gaussian effects through the work-buffer modifier, after a performance spike; shares work with phase 7 |

## 7. Follow-ons

| Feature | Shape |
| --- | --- |
| Orbit-aware blends | a blend that swings around the focus points (the focus point moving straight, the offset turning), so moving between two orbit cameras circles the product instead of passing through it; today's blend is v1.44.0's annotation move |
| Blending looks | interpolating the looks' numbers across a transition (a disabled effect as zero intensity); today the look switches halfway |
| New post effects, LUT | new keys in a look's `postEffects`; a LUT needs an asset and a file format (`.cube` needs its own table, a strip fits `image`) |
| Gaussian transitions and reveals | built for splats (`visible` and `transition`, §2.3); transitions by volume, feathered by its falloff, remain |
| More volume shapes | painted selections, meshes |
| Buttons | top-level `buttons: [{ label, icon?, type, initial?, on }]` (`type` is `press` or `toggle`) with `press`, `activate` and `deactivate` events, shown in a bar by the built-in UI and exposed to hosts as `buttons` and `pressButton(i)`. Layer toggles, variant switches and camera or animation pickers are all buttons; exclusive groups come with them |
| Event system growth | §2.6 |

## 8. Open questions

1. **Opacity:** cost of animated opacity, and whether alpha crossfade looks acceptable or blending wants something depth-aware.
2. **Residency:** decided for phase 6: hidden (`visible: false`) splats are loaded and kept, and count in the bounds, so switching to one is instant and the framing doesn't jump. Revisit with phase 7's runtime opacity if memory says otherwise.
3. **"Full detail" for captures** of streamed content: what a capture waits for, and for how long.
4. **Engine checks:** fog in the `CameraFrame` override and the stochastic renderer; opacity and effects on the stochastic renderer's direct path, which bypasses the work buffer; the dynamic sky in XR.
5. **Bound camera `fov` values in tracks** to `CAMERA_FOV_RANGE`? Only together with the monorepo, after checking published animations.
6. **Legacy `window.*` hooks:** keep until thumbnail and telemetry consumers have a supported migration.

## 9. Out of scope

- Multiple scenes or backgrounds; several splats compose within one scene.
- Merging settings or layers from several tools: one document, last write wins, and tools detect changes made since they loaded it.
- Non-uniform scale; more than one collision; tilted collision.
- Variants that switch annotations, sounds or volumes along with splats; visibility switches splats only.
- On-screen buttons and control groups (§7).
- Crossfades between two camera shots (they need two renders).
- Scripting: loops, expressions, general logic.
- Links to arbitrary external URLs; links go to other scenes, resolved by the host (§2.6).
- Capability profiles in the format; signed URLs (straightforward later with asset tables); web-component and other framework bindings; server-side rendering of a React binding.
