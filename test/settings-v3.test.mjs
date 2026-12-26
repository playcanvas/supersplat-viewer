import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

// Tests run against the built artifact. Run `npm run build` first (`npm test` does both).
import { generatedTrack, sampleTrack } from '../dist/authoring.js';
import { gsplatFormatOf, importSettings, validateSettings, validateV3 } from '../dist/settings.js';

// The v3 schema's shape, reference and strict checks, case by case, ending with the spec's own
// example (docs/experience-settings-v3.md §2), which must pass the strict check.
describe('validateV3', () => {
    const T = { duration: 10, loopMode: 'none', interpolation: 'linear' };
    const pose = { position: [0, 1, 0], lookAt: [0, 1, -1], fov: 60 };
    // the tour moves camera 1's node 3, which looks at node 2, and rolls it
    const track = {
        ...T,
        target: { node: 3 },
        interpolation: 'spline',
        smoothness: 1,
        keyframes: {
            times: [0, 10],
            values: { position: [0, 1, 0, 1, 1, 0], roll: [0, 15] }
        }
    };
    const pe = {
        sharpness: { enabled: false, amount: 0.04 },
        bloom: { enabled: false, intensity: 0.1, blurLevel: 3 },
        grading: { enabled: false, brightness: 1, contrast: 1, saturation: 1, tint: [1, 1, 1] },
        vignette: { enabled: false, intensity: 0.62, inner: 0.3, outer: 0.75, curvature: 1 },
        fringing: { enabled: false, intensity: 100 }
    };

    // nodes: 0 scene (top-level), 1 garden, 2 entrance, 3 tour; splats 0 summer, 1 winter (both on node 1); camera 0
    // on node 2, camera 1 (locked, handing over to camera 0) on node 3
    const base = () => ({
        version: 3,
        baseUrl: '.',
        assets: {
            gsplat: [
                { name: 'Summer', url: 'summer/lod-meta.json', format: 'streamed-sog' },
                { url: 'winter/lod-meta.json', format: 'streamed-sog' }
            ],
            image: [{ url: 'skybox.webp' }],
            audio: [{ url: 'ambience.mp3' }, { url: 'water.mp3' }],
            mesh: [{ url: 'scene.glb' }],
            voxel: [{ url: 'scene.voxel.json' }]
        },
        rendering: { highPrecisionRendering: false },
        looks: [{ name: 'Day', tonemapping: 'linear', postEffects: pe }],
        background: { color: [0, 0, 0], skybox: { type: 'image', image: 0 } },
        nodes: [
            { name: 'Scene', transform: { rotation: [0, 45, 0] }, children: [1, 2, 3] },
            { name: 'Garden' },
            { name: 'Entrance' },
            { name: 'Tour', lookAt: { node: 2 } }
        ],
        elements: {
            splat: [
                { node: 1, gsplat: 0 },
                { node: 1, gsplat: 1, visible: false }
            ],
            camera: [
                {
                    name: 'Entrance',
                    node: 2,
                    fov: 60,
                    focus: 1,
                    controls: { modes: ['orbit', 'walk'], mode: 'walk', bounds: 0 },
                    transition: { type: 'blend' },
                    listed: true
                },
                { node: 3, fov: 60, controls: { modes: [], takeover: 0 }, transition: { type: 'fade', duration: 1 } }
            ],
            sound: [
                { audio: 0, gain: 0.4, loop: true, autoplay: true },
                { node: 1, audio: 1, distance: 20, gain: 1, loop: true, autoplay: false }
            ],
            collision: [{ node: 1, voxel: 0 }],
            volume: [
                { node: 0, shapes: [{ node: 1, shape: 'box', halfExtents: [1, 2.5, 1] }], falloff: 0.2 },
                {
                    node: 0,
                    shapes: [{ node: 2, shape: 'sphere', radius: 3 }],
                    on: {
                        enter: [
                            { action: 'playSound', sound: 1 },
                            { action: 'set', target: { splat: 1 }, values: { visible: 1 } }
                        ],
                        exit: [{ action: 'stopSound', sound: 1 }],
                        click: [{ action: 'selectAnnotation', annotation: 0 }]
                    }
                }
            ],
            effect: [
                { volume: 0, type: 'hide', enabled: false, splats: [0] },
                { volume: 0, type: 'hide', invert: true }
            ],
            annotation: [
                {
                    node: 0,
                    title: 'Doorway',
                    text: '…',
                    camera: 0,
                    view: { position: [0, 1.5, 0], target: [0, 1, -3], fov: 50 },
                    on: { select: [{ action: 'custom', name: 'open-booking' }] }
                }
            ]
        },
        animations: [
            {
                name: 'Tour',
                controllable: true,
                duration: 10,
                loopMode: 'repeat',
                tracks: [track],
                markers: [{ time: 3, actions: [{ action: 'set', target: { splat: 1 }, values: { visible: 1 } }] }],
                on: { end: [{ action: 'setCamera', camera: 0 }], interrupt: [] }
            }
        ],
        start: { camera: 1, animations: [0] }
    });

    const expectOk = (name, s, strict = false) => {
        it(`accepts ${name}`, () => {
            assert.doesNotThrow(() => validateV3(s, { strict }));
        });
    };
    const expectErr = (name, s) => {
        it(`rejects ${name}`, () => {
            assert.throws(() => validateV3(s));
        });
    };
    // accepted by shape validation, rejected by the strict check
    const expectStrictErr = (name, s) => {
        it(`accepts ${name}, and the strict check rejects it`, () => {
            assert.doesNotThrow(() => validateV3(s));
            assert.throws(() => validateV3(s, { strict: true }), /not supported by this viewer/);
        });
    };
    const mod = (f) => {
        const s = base();
        f(s);
        return s;
    };
    const el = (s) => s.elements;
    const minimal = (nodes) => ({
        version: 3,
        assets: {},
        rendering: base().rendering,
        looks: base().looks,
        background: { color: [0, 0, 0] },
        nodes
    });

    // --- structure ---
    expectOk('full example', base());
    expectErr(
        'a node looking at itself',
        mod((s) => {
            s.nodes[3].lookAt = { node: 3 };
        })
    );
    expectOk(
        'a node looking at one elsewhere in the tree, above it',
        mod((s) => {
            s.nodes[3].lookAt = { node: 0 };
        }),
        true
    );
    expectErr(
        'a node looking at one below it, which turning it would move',
        mod((s) => {
            s.nodes.push({ name: 'Lens' });
            s.nodes[3].children = [4];
            s.nodes[3].lookAt = { node: 4 };
        })
    );
    expectErr(
        'nodes whose turning loops: each looks at a node under the other',
        mod((s) => {
            // 4 P looks at 7 (under 5 Q), and Q at 6 (under P)
            s.nodes.push({ name: 'P', children: [6], lookAt: { node: 7 } }, { name: 'Q', children: [7], lookAt: { node: 6 } }, {}, {});
            s.nodes[0].children.push(4, 5);
        })
    );
    expectErr(
        'a node looking at another with a rotation of its own',
        mod((s) => {
            s.nodes[3].transform = { rotation: [0, 10, 0] };
        })
    );
    expectErr(
        "a camera with a focus whose node looks at another",
        mod((s) => {
            el(s).camera[1].focus = 1;
        })
    );
    expectErr(
        'a camera with no focus whose node looks at nothing',
        mod((s) => {
            delete el(s).camera[0].focus;
        })
    );
    expectOk('full example, strict', base(), true);
    expectOk('minimal: one node', minimal([{}]));
    expectOk('no nodes', minimal([]));
    expectErr(
        'child out of range',
        mod((s) => {
            s.nodes[0].children.push(9);
        })
    );
    expectErr(
        'node with two parents',
        mod((s) => {
            s.nodes[1].children = [2];
        })
    );
    expectErr(
        'cycle through the top node',
        mod((s) => {
            s.nodes[2].children = [0];
        })
    );
    expectErr(
        'node is its own child',
        mod((s) => {
            s.nodes[1].children = [1];
        })
    );
    expectErr(
        'cycle beside a top-level node',
        mod((s) => {
            s.nodes.push({ children: [4] }, { children: [3] });
        })
    );
    expectOk(
        'second top-level node',
        mod((s) => {
            s.nodes.push({ name: 'Extra', children: [5] }, {});
            el(s).splat[0].node = 5;
        })
    );
    expectOk(
        'stray root field ignored',
        mod((s) => {
            s.root = 9;
        })
    );
    expectOk(
        'unknown element type ignored',
        mod((s) => {
            el(s).light = [{ node: 1 }];
        })
    );
    expectErr(
        'version 2',
        mod((s) => {
            s.version = 2;
        })
    );

    // --- names ---
    expectOk(
        'element names (repeats allowed)',
        mod((s) => {
            el(s).splat[0].name = 'a';
            el(s).splat[1].name = 'a';
            el(s).camera[0].name = 'Entrance';
            el(s).volume[0].name = 'tree';
        })
    );
    expectErr(
        'element name not a string',
        mod((s) => {
            el(s).sound[0].name = 3;
        })
    );
    expectErr(
        'asset name not a string',
        mod((s) => {
            s.assets.image[0].name = 3;
        })
    );
    expectErr(
        'node name not a string',
        mod((s) => {
            s.nodes[1].name = 3;
        })
    );

    // --- assets ---
    expectErr(
        'gsplat asset without format',
        mod((s) => {
            delete s.assets.gsplat[0].format;
        })
    );
    expectOk(
        'unknown gsplat format accepted',
        mod((s) => {
            s.assets.gsplat[0].format = 'nerf';
        })
    );
    expectStrictErr(
        'unknown gsplat format',
        mod((s) => {
            s.assets.gsplat[0].format = 'nerf';
        })
    );
    expectErr(
        'asset without url',
        mod((s) => {
            delete s.assets.audio[0].url;
        })
    );
    expectErr(
        'image skybox out of range',
        mod((s) => {
            s.background.skybox.image = 1;
        })
    );

    // --- elements ---
    expectErr(
        'splat node out of range',
        mod((s) => {
            el(s).splat[0].node = 5;
        })
    );
    expectErr(
        'splat gsplat out of range',
        mod((s) => {
            el(s).splat[0].gsplat = 5;
        })
    );
    expectErr(
        'fractional index',
        mod((s) => {
            el(s).splat[0].gsplat = 0.5;
        })
    );
    expectErr(
        'splat with old asset key',
        mod((s) => {
            el(s).splat[0].asset = el(s).splat[0].gsplat;
            delete el(s).splat[0].gsplat;
        })
    );
    expectErr(
        'camera without node',
        mod((s) => {
            delete el(s).camera[0].node;
        })
    );
    expectOk(
        'camera fade',
        mod((s) => {
            el(s).camera[0].fade = 1;
        }),
        true
    );
    expectErr(
        'camera fade > 1',
        mod((s) => {
            el(s).camera[0].fade = 1.5;
        })
    );
    expectErr(
        'camera without focus',
        mod((s) => {
            delete el(s).camera[0].focus;
        })
    );
    expectErr(
        'camera focus of 0',
        mod((s) => {
            el(s).camera[0].focus = 0;
        })
    );
    expectErr(
        'two cameras on one node',
        mod((s) => {
            el(s).camera.push({ node: 2, fov: 60, focus: 1 });
        })
    );
    expectErr(
        'camera modes without mode',
        mod((s) => {
            delete el(s).camera[0].controls.mode;
        })
    );
    expectErr(
        'camera mode not among modes',
        mod((s) => {
            el(s).camera[0].controls.mode = 'fly';
        })
    );
    expectErr(
        'camera mode unknown',
        mod((s) => {
            el(s).camera[0].controls.mode = 'swim';
        })
    );
    expectOk(
        'camera mode without modes',
        mod((s) => {
            el(s).camera[0].controls = { mode: 'fly' };
        })
    );
    expectOk(
        'camera without controls',
        mod((s) => {
            delete el(s).camera[0].controls;
        })
    );
    expectOk(
        'a locked camera without a takeover',
        mod((s) => {
            delete el(s).camera[1].controls.takeover;
        })
    );
    expectErr(
        'a takeover to a locked camera',
        mod((s) => {
            el(s).camera[0].controls = { modes: [] };
        })
    );
    expectErr(
        'a takeover to itself',
        mod((s) => {
            el(s).camera[1].controls.takeover = 1;
        })
    );
    expectErr(
        'a takeover out of range',
        mod((s) => {
            el(s).camera[1].controls.takeover = 2;
        })
    );
    expectErr(
        'a takeover on a camera the user moves',
        mod((s) => {
            el(s).camera[0].controls.takeover = 1;
        })
    );
    expectErr(
        'a mode on a locked camera',
        mod((s) => {
            el(s).camera[1].controls.mode = 'orbit';
        })
    );
    expectErr(
        'orbit limits on a camera without orbit',
        mod((s) => {
            el(s).camera[0].controls = { modes: ['walk'], mode: 'walk', orbit: { pan: false } };
        })
    );
    expectErr(
        'bounds on a locked camera',
        mod((s) => {
            el(s).camera[1].controls.bounds = 0;
        })
    );
    expectErr(
        'bounds out of range',
        mod((s) => {
            el(s).camera[0].controls.bounds = 2;
        })
    );
    expectErr(
        'a track moving a camera the user moves',
        mod((s) => {
            s.animations[0].tracks[0] = { ...track, target: { node: 2 } };
        })
    );
    expectErr(
        'a fade without a duration',
        mod((s) => {
            delete el(s).camera[1].transition.duration;
        })
    );
    expectErr(
        'a negative transition duration',
        mod((s) => {
            el(s).camera[0].transition.duration = -1;
        })
    );
    expectErr(
        'an unknown transition',
        mod((s) => {
            el(s).camera[0].transition.type = 'wipe';
        })
    );
    expectOk(
        'a hidden splat with each transition and its settings',
        mod((s) => {
            el(s).splat[0].visible = false;
            el(s).splat[0].transition = { type: 'reveal', duration: 1, from: 2, softness: 0.5 };
            el(s).splat[1].transition = { type: 'scatter', duration: 0.8, distance: 2 };
            s.animations[0].tracks.push({
                target: { splat: 0 },
                duration: 10,
                loopMode: 'none',
                interpolation: 'step',
                keyframes: { times: [0, 5], values: { visible: [0, 1] } }
            });
        })
    );
    expectOk(
        'a dissolve with no grain, and a set showing a splat',
        mod((s) => {
            el(s).splat[0].transition = { type: 'dissolve', duration: 0 };
            s.animations[0].markers = [{ time: 1, actions: [{ action: 'set', target: { splat: 0 }, values: { visible: 1 } }] }];
        })
    );
    expectErr(
        'a splat transition without a duration',
        mod((s) => {
            el(s).splat[0].transition = { type: 'fade' };
        })
    );
    expectErr(
        'an unknown splat transition',
        mod((s) => {
            el(s).splat[0].transition = { type: 'blend', duration: 1 };
        })
    );
    expectErr(
        'a reveal from a node out of range',
        mod((s) => {
            el(s).splat[0].transition = { type: 'reveal', duration: 1, from: 9 };
        })
    );
    expectErr(
        'a scatter distance of 0',
        mod((s) => {
            el(s).splat[0].transition = { type: 'scatter', duration: 1, distance: 0 };
        })
    );
    expectErr(
        'a visible that is not a boolean',
        mod((s) => {
            el(s).splat[0].visible = 1;
        })
    );
    expectOk(
        'a listed camera named by its node',
        mod((s) => {
            delete el(s).camera[0].name;
        })
    );
    expectErr(
        'a listed camera with no name, on a node with none',
        mod((s) => {
            delete el(s).camera[0].name;
            delete s.nodes[2].name;
        })
    );
    expectErr(
        'an annotation camera out of range',
        mod((s) => {
            el(s).annotation[0].camera = 2;
        })
    );
    expectErr(
        'repeated mode',
        mod((s) => {
            el(s).camera[0].controls.modes = ['walk', 'walk'];
        })
    );
    expectErr(
        'orbit distance min 0',
        mod((s) => {
            el(s).camera[0].controls.orbit = { distance: [0, 5] };
        })
    );
    expectErr(
        'orbit pitch min > max',
        mod((s) => {
            el(s).camera[0].controls.orbit = { pitch: [10, 5] };
        })
    );
    expectErr(
        'spatial sound (distance) without node',
        mod((s) => {
            delete el(s).sound[1].node;
        })
    );
    expectOk(
        'sound without distance is non-spatial',
        mod((s) => {
            delete el(s).sound[1].distance;
        })
    );
    expectOk(
        'non-spatial sound with a node',
        mod((s) => {
            el(s).sound[0].node = 1;
        })
    );
    expectErr(
        'sound audio out of range',
        mod((s) => {
            el(s).sound[0].audio = 2;
        })
    );
    expectErr(
        'sound gain > 1',
        mod((s) => {
            el(s).sound[0].gain = 2;
        })
    );
    expectErr(
        'sound without gain',
        mod((s) => {
            delete el(s).sound[0].gain;
        })
    );
    expectOk(
        'sound pitch',
        mod((s) => {
            el(s).sound[0].pitch = 0.5;
        })
    );
    expectErr(
        'sound pitch below 0.25',
        mod((s) => {
            el(s).sound[0].pitch = 0.1;
        })
    );
    expectOk(
        'a mesh, its asset also the collision',
        mod((s) => {
            el(s).mesh = [{ name: 'Bench', node: 2, mesh: 0 }];
            el(s).collision[0] = { node: 1, mesh: 0 };
        })
    );
    expectErr(
        'mesh asset out of range',
        mod((s) => {
            el(s).mesh = [{ node: 2, mesh: 1 }];
        })
    );
    expectErr(
        'mesh node out of range',
        mod((s) => {
            el(s).mesh = [{ node: 9, mesh: 0 }];
        })
    );
    expectErr(
        'mesh without its asset',
        mod((s) => {
            el(s).mesh = [{ node: 2 }];
        })
    );
    expectErr(
        'two collisions',
        mod((s) => {
            el(s).collision.push({ node: 2, mesh: 0 });
        })
    );
    expectErr(
        'collision with both tables',
        mod((s) => {
            el(s).collision[0].mesh = 0;
        })
    );
    expectErr(
        'collision voxel out of range',
        mod((s) => {
            el(s).collision[0].voxel = 3;
        })
    );
    expectOk(
        'voxel collision lighting',
        mod((s) => {
            el(s).collision[0].lighting = { cutoff: 0.8, max: 64 };
        })
    );
    expectErr(
        'collision lighting cutoff of 1',
        mod((s) => {
            el(s).collision[0].lighting = { cutoff: 1 };
        })
    );
    expectErr(
        'collision lighting max of 0',
        mod((s) => {
            el(s).collision[0].lighting = { max: 0 };
        })
    );
    expectErr(
        'mesh collision lighting',
        mod((s) => {
            el(s).collision[0] = { node: 1, mesh: 0, lighting: {} };
        })
    );
    expectErr(
        'tilted collision',
        mod((s) => {
            s.nodes[0].transform.rotation = [10, 0, 0];
        })
    );
    expectOk(
        'tilted volume',
        mod((s) => {
            s.nodes[0].transform.rotation = [10, 0, 0];
            el(s).collision = [];
        })
    );
    expectErr(
        'box with a zero half-extent',
        mod((s) => {
            el(s).volume[0].shapes[0].halfExtents = [1, 0, 1];
        })
    );
    expectErr(
        'box without halfExtents',
        mod((s) => {
            delete el(s).volume[0].shapes[0].halfExtents;
        })
    );
    expectErr(
        'sphere without radius',
        mod((s) => {
            delete el(s).volume[1].shapes[0].radius;
        })
    );
    expectOk(
        'capsule, cylinder and cone volumes',
        mod((s) => {
            el(s).volume.push(
                { node: 0, shapes: [{ node: 1, shape: 'capsule', radius: 0.5, height: 2 }] },
                { node: 0, shapes: [{ node: 1, shape: 'cylinder', radius: 1, height: 2 }] },
                { node: 0, shapes: [{ node: 2, shape: 'cone', radius: 1, height: 1.5 }], on: { exit: [] } }
            );
        })
    );
    expectOk(
        'every engine shape is supported',
        mod((s) => {
            el(s).volume.push({
                node: 0,
                shapes: [
                    { node: 1, shape: 'capsule', radius: 0.5, height: 2 },
                    { node: 2, shape: 'cylinder', radius: 1, height: 2 }
                ]
            });
            el(s).volume.push({ node: 0, shapes: [{ node: 2, shape: 'cone', radius: 1, height: 1.5 }] });
        }),
        true
    );
    expectErr(
        'cone without height',
        mod((s) => {
            el(s).volume.push({ node: 0, shapes: [{ node: 1, shape: 'cone', radius: 1 }] });
        })
    );
    expectErr(
        'cylinder with zero radius',
        mod((s) => {
            el(s).volume.push({ node: 0, shapes: [{ node: 1, shape: 'cylinder', radius: 0, height: 2 }] });
        })
    );
    expectOk(
        'a volume of two shapes',
        mod((s) => {
            el(s).volume[0].shapes.push({ node: 2, shape: 'sphere', radius: 1 });
        })
    );
    expectErr(
        'a volume without shapes',
        mod((s) => {
            el(s).volume[0].shapes = [];
        })
    );
    expectErr(
        'a volume of more than 8 shapes',
        mod((s) => {
            s.nodes[0].children.push(3, 4, 5, 6, 7, 8, 9);
            for (let i = 3; i <= 9; i++) s.nodes.push({});
            el(s).volume[0].shapes = [1, 2, 3, 4, 5, 6, 7, 8, 9].map((node) => ({ node, shape: 'sphere', radius: 1 }));
        })
    );
    expectOk(
        'a volume of 8 shapes',
        mod((s) => {
            s.nodes[0].children.push(4, 5, 6, 7, 8);
            for (let i = 4; i <= 8; i++) s.nodes.push({});
            el(s).volume[0].shapes = [1, 2, 3, 4, 5, 6, 7, 8].map((node) => ({ node, shape: 'sphere', radius: 1 }));
        })
    );
    expectErr(
        'a shape not on a child of its volume’s node',
        mod((s) => {
            el(s).volume[0].shapes[0].node = 0;
        })
    );
    expectErr(
        'two shapes of a volume on one node',
        mod((s) => {
            el(s).volume[0].shapes.push({ node: 1, shape: 'sphere', radius: 1 });
        })
    );
    expectErr(
        'a shape’s node out of range',
        mod((s) => {
            el(s).volume[0].shapes[0].node = 9;
        })
    );
    expectErr(
        'negative falloff',
        mod((s) => {
            el(s).volume[0].falloff = -0.1;
        })
    );
    expectOk(
        'unknown volume shape accepted',
        mod((s) => {
            el(s).volume.push({ node: 0, shapes: [{ node: 1, shape: 'torus', radius: 1 }] });
        })
    );
    expectStrictErr(
        'unknown volume shape',
        mod((s) => {
            el(s).volume.push({ node: 0, shapes: [{ node: 1, shape: 'torus', radius: 1 }] });
        })
    );
    expectErr(
        'effect volume out of range',
        mod((s) => {
            el(s).effect[0].volume = 4;
        })
    );
    expectErr(
        'effect splat out of range',
        mod((s) => {
            el(s).effect[0].splats = [7];
        })
    );
    expectOk(
        'hides by each transition across the falloff, with its settings',
        mod((s) => {
            el(s).effect[0].transition = { type: 'reveal', softness: 1 };
            el(s).effect[1].transition = { type: 'scatter', distance: 2 };
        })
    );
    expectOk(
        'a dissolve with patches',
        mod((s) => {
            el(s).effect[0].transition = { type: 'dissolve', grain: 0.5 };
        })
    );
    expectOk(
        'a cut with its rim, easing over a fade, strict',
        mod((s) => {
            el(s).effect[0].transition = { type: 'cut', color: [1, 0.5, 0], glow: 4, width: 3 };
            el(s).effect[0].fade = 1.5;
        }),
        true
    );
    expectErr(
        'a cut rim colour below 0',
        mod((s) => {
            el(s).effect[0].transition = { type: 'cut', color: [1, -0.5, 0] };
        })
    );
    expectErr(
        'a cut rim width below 0',
        mod((s) => {
            el(s).effect[0].transition = { type: 'cut', width: -1 };
        })
    );
    expectOk(
        'a move carried by a node, strict',
        mod((s) => {
            el(s).effect[1] = { volume: el(s).effect[1].volume, type: 'move', node: 0 };
        }),
        true
    );
    expectErr(
        'a move node out of range',
        mod((s) => {
            el(s).effect[1] = { volume: el(s).effect[1].volume, type: 'move', node: 99 };
        })
    );
    expectErr(
        'an effect fade below 0',
        mod((s) => {
            el(s).effect[0].fade = -1;
        })
    );
    expectOk(
        'a wind with its settings, strict',
        mod((s) => {
            el(s).effect[1] = { ...el(s).effect[1], type: 'wind', strength: 0.1, speed: 1, direction: 270, gust: 0, flutter: 0, flutterSpeed: 2, leafSize: 0.2 };
        }),
        true
    );
    expectErr(
        'a wind gust over 1',
        mod((s) => {
            el(s).effect[1] = { ...el(s).effect[1], type: 'wind', gust: 2 };
        })
    );
    expectErr(
        'a wind leaf size of 0',
        mod((s) => {
            el(s).effect[1] = { ...el(s).effect[1], type: 'wind', leafSize: 0 };
        })
    );
    expectErr(
        'a hide transition of an unknown kind',
        mod((s) => {
            el(s).effect[0].transition = { type: 'blend' };
        })
    );
    expectErr(
        'a reveal softness of 0',
        mod((s) => {
            el(s).effect[0].transition = { type: 'reveal', softness: 0 };
        })
    );
    expectErr(
        'a reveal softness over 1',
        mod((s) => {
            el(s).effect[0].transition = { type: 'reveal', softness: 1.5 };
        })
    );
    expectErr(
        'effect enabled not a boolean',
        mod((s) => {
            el(s).effect[0].enabled = 1;
        })
    );
    expectErr(
        'effect invert not a boolean',
        mod((s) => {
            el(s).effect[1].invert = 1;
        })
    );
    expectStrictErr(
        'placeholder effect type',
        mod((s) => {
            el(s).effect[1].type = 'leaves';
        })
    );
    expectOk(
        'unknown effect type accepted',
        mod((s) => {
            el(s).effect[1].type = 'smoke';
        })
    );
    expectStrictErr(
        'unknown effect type',
        mod((s) => {
            el(s).effect[1].type = 'smoke';
        })
    );
    expectOk(
        'volume without events',
        mod((s) => {
            delete el(s).volume[1].on;
        })
    );
    expectErr(
        'volume events not an object',
        mod((s) => {
            el(s).volume[1].on = [];
        })
    );
    expectOk(
        'triggers are not part of v3 (ignored)',
        mod((s) => {
            el(s).trigger = [{ volume: 9, on: { enter: [{ action: 'playSound', sound: 9 }] } }];
        })
    );
    expectErr(
        'annotation node out of range',
        mod((s) => {
            el(s).annotation[0].node = 7;
        })
    );
    expectOk(
        'annotation without view',
        mod((s) => {
            delete el(s).annotation[0].view;
        })
    );
    expectOk(
        'annotation view without fov',
        mod((s) => {
            delete el(s).annotation[0].view.fov;
        })
    );
    expectOk(
        'annotation view with no camera, unused',
        mod((s) => {
            delete el(s).annotation[0].camera;
        })
    );
    expectOk(
        'annotation framed by the scene\'s annotation camera',
        mod((s) => {
            delete el(s).annotation[0].camera;
            s.annotationCamera = 0;
        })
    );
    expectErr(
        'annotation view on a locked camera',
        mod((s) => {
            el(s).annotation[0].camera = 1;
        })
    );
    expectErr(
        'annotation view on a locked scene annotation camera',
        mod((s) => {
            delete el(s).annotation[0].camera;
            s.annotationCamera = 1;
        })
    );
    expectErr(
        'scene annotation camera out of range',
        mod((s) => {
            s.annotationCamera = 99;
        })
    );
    expectErr(
        'annotation view without target',
        mod((s) => {
            delete el(s).annotation[0].view.target;
        })
    );

    // --- rendering and background ---
    expectOk(
        'fog distance',
        mod((s) => {
            s.rendering.fog = { color: [1, 1, 1], distance: 40 };
        })
    );
    expectOk(
        'fog switched off, keeping its settings',
        mod((s) => {
            s.rendering.fog = { enabled: false, color: [1, 1, 1], distance: 40 };
        })
    );
    expectErr(
        'fog enabled not a boolean',
        mod((s) => {
            s.rendering.fog = { enabled: 1, color: [1, 1, 1], distance: 40 };
        })
    );
    expectErr(
        'fog zero distance',
        mod((s) => {
            s.rendering.fog = { color: [1, 1, 1], distance: 0 };
        })
    );
    expectErr(
        'fog intensity (old shape)',
        mod((s) => {
            s.rendering.fog = { color: [1, 1, 1], intensity: 0.3 };
        })
    );
    expectOk(
        'dynamic skybox',
        mod((s) => {
            s.background.skybox = {
                type: 'dynamic',
                timeOfDay: 16.5,
                clouds: 'volumetric',
                cloudCoverage: 0.45,
                rotation: 10
            };
        })
    );
    expectErr(
        'dynamic skybox timeOfDay 25',
        mod((s) => {
            s.background.skybox = { type: 'dynamic', timeOfDay: 25 };
        })
    );
    expectErr(
        'tonemapping none, which v3 leaves to linear',
        mod((s) => {
            s.looks[0].tonemapping = 'none';
        })
    );
    expectErr(
        'bad tonemapping',
        mod((s) => {
            s.looks[0].tonemapping = 'agx';
        })
    );
    expectErr(
        'no looks',
        mod((s) => {
            s.looks = [];
        })
    );
    expectErr(
        'looks missing',
        mod((s) => {
            delete s.looks;
        })
    );
    expectErr(
        'a look without post effects',
        mod((s) => {
            delete s.looks[0].postEffects;
        })
    );
    expectOk(
        'a second look a camera takes',
        mod((s) => {
            s.looks.push({ name: 'Night', tonemapping: 'aces', postEffects: pe });
            el(s).camera[0].look = 1;
        }),
        true
    );
    expectErr(
        'a camera look out of range',
        mod((s) => {
            el(s).camera[0].look = 1;
        })
    );
    expectErr(
        'tone mapping left in rendering',
        mod((s) => {
            s.rendering.tonemapping = 'agx';
            delete s.looks;
        })
    );

    // --- actions and events ---
    const setOn = (a) =>
        mod((s) => {
            el(s).volume[1].on.enter = [a];
        });
    expectErr(
        'playSound out of range',
        mod((s) => {
            el(s).volume[1].on.enter[0].sound = 3;
        })
    );
    expectErr(
        'set splat out of range',
        mod((s) => {
            el(s).volume[1].on.enter[1].target = { splat: 4 };
        })
    );
    expectErr(
        'set visible > 1',
        mod((s) => {
            el(s).volume[1].on.enter[1].values = { visible: 2 };
        })
    );
    expectErr(
        'set visible as array',
        mod((s) => {
            el(s).volume[1].on.enter[1].values = { visible: [1] };
        })
    );
    expectErr(
        'set negative duration',
        mod((s) => {
            el(s).volume[1].on.enter[1].duration = -1;
        })
    );
    expectErr(
        'set with no values',
        mod((s) => {
            el(s).volume[1].on.enter[1].values = {};
        })
    );
    expectErr(
        'set without target',
        mod((s) => {
            delete el(s).volume[1].on.enter[1].target;
        })
    );
    expectOk('set sound gain (fade)', setOn({ action: 'set', target: { sound: 0 }, values: { gain: 0 }, duration: 2 }));
    expectErr('set sound out of range', setOn({ action: 'set', target: { sound: 5 }, values: { gain: 0 } }));
    expectOk('set effect enabled', setOn({ action: 'set', target: { effect: 1 }, values: { enabled: 1 } }));
    expectErr('set effect enabled > 1', setOn({ action: 'set', target: { effect: 1 }, values: { enabled: 2 } }));
    expectStrictErr('set effect strength', setOn({ action: 'set', target: { effect: 1 }, values: { strength: 0.2 } }));
    expectOk(
        'set camera fov and fade',
        setOn({ action: 'set', target: { camera: 0 }, values: { fov: 40, fade: 1 } }),
        true
    );
    expectStrictErr(
        'set camera position: a camera moves with its node',
        setOn({ action: 'set', target: { camera: 0 }, values: { position: [1, 2, 3] } })
    );
    expectOk(
        'set node position (array)',
        setOn({ action: 'set', target: { node: 1 }, values: { position: [1, 2, 3] } }),
        true
    );
    expectOk('set the roll of a node looking at another', setOn({ action: 'set', target: { node: 3 }, values: { roll: 30 } }), true);
    expectErr(
        'set the rotation of a node looking at another',
        setOn({ action: 'set', target: { node: 3 }, values: { rotation: [0, 30, 0] } })
    );
    expectErr(
        'set node position with 2 numbers',
        setOn({ action: 'set', target: { node: 2 }, values: { position: [1, 2] } })
    );
    expectOk(
        'set setting timeOfDay',
        setOn({ action: 'set', target: { setting: 'background.skybox' }, values: { timeOfDay: 20 } })
    );
    expectOk('set splat time', setOn({ action: 'set', target: { splat: 0 }, values: { time: 2.5 } }));
    expectStrictErr('set with unknown value', setOn({ action: 'set', target: { sound: 0 }, values: { speed: 2 } }));
    expectOk('set sound pitch', setOn({ action: 'set', target: { sound: 0 }, values: { pitch: 2 } }));
    expectErr('set sound pitch out of range', setOn({ action: 'set', target: { sound: 0 }, values: { pitch: 8 } }));
    expectOk('setWeight is not v3 (ignored)', setOn({ action: 'setWeight', splat: 99, weight: 5 }));
    expectErr(
        'selectAnnotation out of range',
        mod((s) => {
            el(s).volume[1].on.click[0].annotation = 3;
        })
    );
    expectOk('openScene', setOn({ action: 'openScene', scene: 'abc123' }));
    expectErr('openScene without scene', setOn({ action: 'openScene' }));
    expectOk('openLink is not v3 (ignored)', setOn({ action: 'openLink', url: 'https://x' }));
    expectErr('playAnimation out of range', setOn({ action: 'playAnimation', animation: 2 }));
    expectErr(
        'marker set target out of range',
        mod((s) => {
            s.animations[0].markers[0].actions[0].target = { splat: 9 };
        })
    );
    expectErr(
        'marker past the end',
        mod((s) => {
            s.animations[0].markers[0].time = 11;
        })
    );
    expectErr(
        'on.end setCamera out of range',
        mod((s) => {
            s.animations[0].on.end[0].camera = 2;
        })
    );
    expectErr(
        'custom without name',
        mod((s) => {
            el(s).annotation[0].on.select[0] = { action: 'custom' };
        })
    );
    expectOk(
        'unknown action and event ignored',
        mod((s) => {
            el(s).volume[1].on.enter.push({ action: 'shake', strength: 3 });
            el(s).volume[1].on.gaze = [{ action: 'whatever' }];
        })
    );
    expectStrictErr(
        'unknown action',
        mod((s) => {
            el(s).volume[1].on.enter.push({ action: 'shake' });
        })
    );
    expectStrictErr(
        'unknown event',
        mod((s) => {
            el(s).volume[1].on.gaze = [];
        })
    );
    expectStrictErr(
        'unknown action in a marker',
        mod((s) => {
            s.animations[0].markers[0].actions.push({ action: 'shake' });
        })
    );
    expectErr(
        'action without a name',
        mod((s) => {
            el(s).volume[1].on.enter.push({ sound: 0 });
        })
    );
    expectOk(
        'buttons are not part of v3 (ignored)',
        mod((s) => {
            s.buttons = [{ label: 'x' }];
        })
    );

    // --- tracks (all times in seconds) ---
    const withTimes = (kfTimes) =>
        mod((s) => {
            const n = kfTimes.length;
            const d = Math.max(...kfTimes, 1);
            s.animations[0].duration = d;
            s.animations[0].tracks[0] = {
                ...track,
                duration: d,
                keyframes: {
                    times: kfTimes,
                    values: {
                        position: new Array(n * 3).fill(0),
                        lookAt: new Array(n * 3).fill(0)
                    }
                }
            };
        });
    expectOk('cut', withTimes([0, 5, 10, 10, 15, 20]));
    expectErr('decreasing times', withTimes([0, 10, 5]));
    expectErr('three keys at one time', withTimes([0, 10, 10, 10, 20]));
    expectOk(
        'an animation frame rate',
        mod((s) => {
            s.animations[0].frameRate = 24;
        })
    );
    expectErr(
        'an animation frame rate of 0',
        mod((s) => {
            s.animations[0].frameRate = 0;
        })
    );
    expectErr('cut at last key', withTimes([0, 10, 10]));
    const withTracks = (tracks) =>
        mod((s) => {
            s.animations[0].tracks = [track, ...tracks];
        });
    const fade = { ...T, target: { camera: 0 }, keyframes: { times: [4.5, 5, 5.5], values: { fade: [0, 1, 0] } } };
    const fov = { ...T, target: { camera: 0 }, keyframes: { times: [0, 10], values: { fov: [60, 40] } } };
    expectOk(
        'node + fov + fade + visible + time + gain + enabled + setting tracks',
        withTracks([
            fov,
            fade,
            { ...T, target: { splat: 1 }, keyframes: { times: [0, 10], values: { visible: [0, 1] } } },
            {
                ...T,
                target: { splat: 0 },
                loopMode: 'repeat',
                duration: 6,
                keyframes: { times: [0, 6], values: { time: [0, 6] } }
            },
            { ...T, target: { sound: 1 }, keyframes: { times: [0, 10], values: { gain: [0, 1] } } },
            {
                ...T,
                target: { effect: 0 },
                duration: 2,
                loopMode: 'repeat',
                interpolation: 'step',
                keyframes: { times: [0, 1], values: { enabled: [0, 1] } }
            },
            {
                ...T,
                target: { setting: 'background.skybox' },
                keyframes: { times: [0, 10], values: { timeOfDay: [17, 20] } }
            },
            {
                ...T,
                target: { setting: 'rendering.fog' },
                keyframes: { times: [0, 10], values: { distance: [40, 10] } }
            }
        ]),
        true
    );
    const nodeTrack = {
        ...T,
        target: { node: 1 },
        keyframes: {
            times: [0, 10],
            values: { position: [0, 0, 0, 1, 2, 3], rotation: [0, 0, 0, 0, 90, 0], scale: [1, 2] }
        }
    };
    expectOk('a node transform track, strict', withTracks([nodeTrack]), true);
    expectErr(
        'rotation on a node looking at another',
        withTracks([{ ...nodeTrack, target: { node: 3 }, keyframes: { times: [0], values: { rotation: [0, 0, 0] } } }])
    );
    expectErr(
        'roll on a node looking at nothing',
        withTracks([{ ...nodeTrack, keyframes: { times: [0], values: { roll: [10] } } }])
    );
    expectOk(
        'moving the node a camera the user moves looks at, which only rests facing it',
        mod((s) => {
            s.nodes[2].lookAt = { node: 1 };
            delete el(s).camera[0].focus;
            s.animations[0].tracks = [track, { ...nodeTrack, keyframes: { times: [0], values: { position: [0, 0, 0] } } }];
        })
    );
    expectOk(
        'an animation moving two locked cameras, a tour cutting between shots',
        mod((s) => {
            s.nodes.push({ name: 'Crane' });
            s.nodes[0].children.push(4);
            el(s).camera.push({ node: 4, fov: 60, focus: 1, controls: { modes: [], takeover: 0 } });
            s.animations[0].tracks = [track, { ...nodeTrack, target: { node: 4 }, keyframes: { times: [0], values: { position: [0, 0, 0] } } }];
            s.animations[0].markers.push({ time: 5, actions: [{ action: 'setCamera', camera: 2 }] });
        }),
        true
    );
    expectErr(
        'rotation on a camera the user moves',
        withTracks([{ ...nodeTrack, target: { node: 2 }, keyframes: { times: [0], values: { rotation: [0, 0, 0] } } }])
    );
    expectErr(
        'a node rotation that is not three Euler angles',
        withTracks([{ ...nodeTrack, keyframes: { times: [0, 10], values: { rotation: [0, 0, 0, 1, 0, 90, 0, 1] } } }])
    );
    expectErr('a node target out of range', withTracks([{ ...nodeTrack, target: { node: 9 } }]));
    expectStrictErr(
        'an unknown value on a node',
        withTracks([{ ...T, target: { node: 1 }, keyframes: { times: [0], values: { 'transform.position': [0, 0, 0] } } }])
    );
    expectOk('unknown target kind accepted', withTracks([{ ...fade, target: { light: 0 } }]));
    expectStrictErr('unknown target kind', withTracks([{ ...fade, target: { light: 0 } }]));
    expectStrictErr(
        'unknown value on a known target',
        withTracks([{ ...T, target: { splat: 0 }, keyframes: { times: [0], values: { brightness: [1] } } }])
    );
    expectStrictErr(
        'unknown setting',
        withTracks([
            { ...T, target: { setting: 'rendering.bloom' }, keyframes: { times: [0], values: { intensity: [1] } } }
        ])
    );
    expectErr('target with two kinds', withTracks([{ ...fade, target: { camera: 0, splat: 0 } }]));
    expectErr('camera target out of range', withTracks([{ ...fade, target: { camera: 2 } }]));
    expectErr(
        'effect target out of range',
        withTracks([{ ...T, target: { effect: 5 }, keyframes: { times: [0], values: { enabled: [1] } } }])
    );
    expectErr(
        'sound track out of range',
        withTracks([{ ...T, target: { sound: 7 }, keyframes: { times: [0], values: { gain: [1] } } }])
    );
    expectErr(
        'two cameras moved in one animation',
        mod((s) => {
            el(s).camera.push({ node: 1, fov: 60, focus: 1 });
            s.animations[0].tracks.push({ ...track, target: { node: 1 } });
        })
    );
    expectOk(
        'a camera moved and another camera’s fov',
        mod((s) => {
            el(s).camera.push({ node: 1, fov: 60, focus: 1 });
            s.animations[0].tracks.push({ ...fov, target: { camera: 1 } });
        })
    );
    expectErr(
        'visible with 3 values per key',
        withTracks([{ ...T, target: { splat: 0 }, keyframes: { times: [0], values: { visible: [0, 1, 0] } } }])
    );
    expectErr(
        'visible key > 1',
        withTracks([{ ...T, target: { splat: 0 }, keyframes: { times: [0], values: { visible: [1.5] } } }])
    );
    expectErr(
        'skybox setting value with 2 per key',
        withTracks([
            { ...T, target: { setting: 'background.skybox' }, keyframes: { times: [0], values: { timeOfDay: [1, 2] } } }
        ])
    );
    expectStrictErr(
        'a camera position track: a camera moves with its node',
        withTracks([{ ...fade, target: { camera: 0 }, keyframes: { times: [0], values: { position: [0, 0, 0] } } }])
    );
    const bare = (k) => {
        const t = { ...fade };
        delete t[k];
        return t;
    };
    expectErr('track without duration', withTracks([bare('duration')]));
    expectErr('track without loopMode', withTracks([bare('loopMode')]));
    expectErr('track without interpolation', withTracks([bare('interpolation')]));
    expectErr('track zero duration', withTracks([{ ...fade, duration: 0 }]));
    expectErr('track bad loopMode', withTracks([{ ...fade, loopMode: 'bounce' }]));
    expectErr('bad interpolation', withTracks([{ ...fade, interpolation: 'cubic' }]));
    expectErr('key past the track duration', withTracks([{ ...fade, duration: 5 }]));
    expectErr('negative key time', withTracks([{ ...fade, keyframes: { times: [-1, 0], values: { fade: [0, 1] } } }]));

    // --- animations ---
    const anim = (a) =>
        mod((s) => {
            s.animations[0] = a;
        });
    const loop20 = {
        ...T,
        target: { splat: 0 },
        duration: 20,
        loopMode: 'repeat',
        keyframes: { times: [0, 20], values: { visible: [0, 1] } }
    };
    const short5 = {
        ...T,
        target: { splat: 1 },
        duration: 5,
        keyframes: { times: [0, 5], values: { visible: [0, 1] } }
    };
    const A = { name: 'A', controllable: true };
    expectOk(
        'animation with explicit timing',
        anim({ ...A, duration: 20, loopMode: 'repeat', tracks: [short5, loop20], markers: [{ time: 15, actions: [] }] })
    );
    expectErr('animation without duration', anim({ ...A, loopMode: 'repeat', tracks: [loop20] }));
    expectErr('animation without loopMode', anim({ ...A, duration: 20, tracks: [loop20] }));
    expectErr('animation zero duration', anim({ ...A, duration: 0, loopMode: 'none', tracks: [] }));
    expectErr('animation bad loopMode', anim({ ...A, duration: 20, loopMode: 'bounce', tracks: [loop20] }));
    expectErr(
        'marker past the animation duration',
        anim({ ...A, duration: 5, loopMode: 'none', tracks: [short5], markers: [{ time: 6, actions: [] }] })
    );
    expectOk(
        'animation clock longer than its tracks',
        anim({ ...A, duration: 30, loopMode: 'pingpong', tracks: [loop20], markers: [{ time: 25, actions: [] }] })
    );
    expectOk(
        'markers-only animation',
        anim({
            ...A,
            duration: 3,
            loopMode: 'none',
            tracks: [],
            markers: [{ time: 1, actions: [{ action: 'custom', name: 'x' }] }]
        })
    );
    expectErr(
        'two tracks write the same value',
        anim({
            ...A,
            duration: 20,
            loopMode: 'none',
            tracks: [loop20, { ...loop20, duration: 10, keyframes: { times: [0], values: { visible: [1] } } }]
        })
    );
    expectOk('node, fov and fade tracks on one camera', withTracks([fov, fade]));
    expectErr('animation without controllable', anim({ name: 'A', duration: 20, loopMode: 'none', tracks: [loop20] }));
    expectErr(
        'controllable animation without name',
        anim({ controllable: true, duration: 20, loopMode: 'none', tracks: [loop20] })
    );
    expectOk(
        'background animation without name',
        mod((s) => {
            s.animations[0] = { controllable: false, duration: 20, loopMode: 'repeat', tracks: [loop20] };
        })
    );

    // --- start ---
    expectErr(
        'start.camera out of range',
        mod((s) => {
            s.start.camera = 2;
        })
    );
    expectErr(
        'splats without start.camera',
        mod((s) => {
            delete s.start.camera;
        })
    );
    expectOk(
        'no splats, no start',
        mod((s) => {
            el(s).splat = [];
            el(s).effect.forEach((e) => delete e.splats);
            s.animations = [];
            delete s.start;
            el(s).volume[1].on.enter = [];
        })
    );
    expectErr(
        'start.animations out of range',
        mod((s) => {
            s.start.animations = [0, 1];
        })
    );
    expectErr(
        'start.animations repeats',
        mod((s) => {
            s.start.animations = [0, 0];
        })
    );
    expectOk(
        'two animations start together',
        mod((s) => {
            s.animations.push({
                name: 'Walk',
                controllable: true,
                duration: 6,
                loopMode: 'repeat',
                tracks: [
                    {
                        ...T,
                        target: { splat: 0 },
                        duration: 6,
                        loopMode: 'repeat',
                        keyframes: { times: [0, 6], values: { time: [0, 6] } }
                    }
                ]
            });
            s.start.animations = [1, 0];
        })
    );
    expectOk(
        'old start.animation and start.mode are ignored',
        mod((s) => {
            s.start = { camera: 0, animation: 0, mode: 'fly' };
        })
    );

    // --- the spec's example ---
    const md = readFileSync(new URL('../docs/experience-settings-v3.md', import.meta.url), 'utf8');
    const open = md.indexOf('```jsonc', md.indexOf('## 2. Format')) + 8;
    const block = md.slice(open, md.indexOf('```', open));
    // six camera keys: fill the elided arrays, then strip comments and trailing commas
    const src = block
        .replace(/"position": \[ \/\* … \*\/ \]/g, `"position": ${JSON.stringify(new Array(18).fill(0))}`)
        .replace(/"roll": \[ \/\* … \*\/ \]/, `"roll": ${JSON.stringify(new Array(6).fill(0))}`)
        .replace(/"fov": \[ \/\* … \*\/ \]/, `"fov": ${JSON.stringify(new Array(6).fill(60))}`)
        .replace(/(^|\s)\/\/.*$/gm, '$1')
        .replace(/,(\s*[}\]])/g, '$1');
    expectOk('spec example, strict', JSON.parse(src), true);
});

// docs/experience-settings-v3.md §3: v2 to v3, given the bootstrap's urls and an animated GSAF's
// duration
describe('migration from v2', () => {
    const postEffects = {
        sharpness: { enabled: false, amount: 0 },
        bloom: { enabled: false, intensity: 0.1, blurLevel: 2 },
        grading: { enabled: false, brightness: 1, contrast: 1, saturation: 1, tint: [1, 1, 1] },
        vignette: { enabled: false, intensity: 0.5, inner: 0.3, outer: 0.75, curvature: 1 },
        fringing: { enabled: false, intensity: 0.5 }
    };
    const track = (overrides = {}) => ({
        name: 'Tour',
        duration: 2,
        frameRate: 30,
        loopMode: 'repeat',
        interpolation: 'spline',
        smoothness: 0.5,
        keyframes: {
            times: [0, 30, 60],
            values: {
                position: [0, 1, 2, 3, 4, 5, 6, 7, 8],
                target: [0, 0, 0, 1, 1, 1, 2, 2, 2],
                fov: [60, 65, 70]
            }
        },
        ...overrides
    });
    const v2 = (overrides = {}) => ({
        version: 2,
        tonemapping: 'aces',
        highPrecisionRendering: true,
        background: { color: [0.1, 0.2, 0.3] },
        postEffectSettings: postEffects,
        animTracks: [],
        cameras: [{ initial: { position: [1, 2, 3], target: [0, 1, 0], fov: 70 } }],
        annotations: [],
        startMode: 'default',
        ...overrides
    });

    // where a migrated camera's node puts it, and the point it looks at: the node its node looks
    // at, else `focus` ahead of it, the node's rotation being Euler angles as the engine reads
    // them (`Quat.setFromEulerAngles`), turning -Z to look ahead (`Quat.transformVector`)
    const placeOf = (v3, index) => {
        const camera = v3.elements.camera[index];
        const { position, rotation } = v3.nodes[camera.node].transform;
        const looked = v3.nodes[camera.node].lookAt?.node;
        if (looked !== undefined) {
            // a tour's camera is the child of the node it looks at: placed relative to it
            const target = v3.nodes[looked].transform.position;
            const child = v3.nodes[looked].children?.includes(camera.node);
            return { position: child ? position.map((v, i) => v + target[i]) : position, lookAt: target };
        }
        const [sx, sy, sz] = rotation.map((d) => Math.sin((d * Math.PI) / 360));
        const [cx, cy, cz] = rotation.map((d) => Math.cos((d * Math.PI) / 360));
        const qx = sx * cy * cz - cx * sy * sz;
        const qy = cx * sy * cz + sx * cy * sz;
        const qz = cx * cy * sz - sx * sy * cz;
        const qw = cx * cy * cz + sx * sy * sz;
        // the quaternion turning (0, 0, -1)
        const ix = -qy;
        const iy = qx;
        const iz = -qw;
        const iw = qz;
        const forward = [
            ix * qw + iw * -qx + iy * -qz - iz * -qy,
            iy * qw + iw * -qy + iz * -qx - ix * -qz,
            iz * qw + iw * -qz + ix * -qy - iy * -qx
        ];
        return { position, lookAt: position.map((v, i) => v + forward[i] * camera.focus) };
    };
    const near = (actual, expected) =>
        assert.ok(
            actual.every((v, i) => Math.abs(v - expected[i]) < 1e-9),
            `${JSON.stringify(actual)} is not ${JSON.stringify(expected)}`
        );

    it('keeps the aim of a camera looking nearly along X, within the engine\'s gimbal fold', () => {
        // 066b582a's: 0.2° from looking straight along -X, which getEulerAngles would fold into 90°
        const initial = {
            position: [9.969188690185547, 3.4449944496154785, 0.8302668333053589],
            target: [-4.196501414110719, 4.634531040102908, 0.7808039301073293],
            fov: 110
        };
        const v3 = importSettings(v2({ cameras: [{ initial }] }));
        near(placeOf(v3, 0).lookAt, initial.target);
    });

    it('puts everything under one top-level node with no transform, each camera on a child', () => {
        const v3 = importSettings(v2(), { contentUrl: 'scene/lod-meta.json' });
        // camera 0's, and what the tour that its idle animation moves looks at, the tour under it
        assert.deepStrictEqual(v3.nodes[0], { children: [1, 3] });
        assert.deepStrictEqual(v3.nodes[3].children, [2]);
        assert.strictEqual(v3.nodes.length, 4);
        assert.deepStrictEqual(v3.elements.splat, [{ node: 0, gsplat: 0 }]);
        assert.deepStrictEqual(v3.assets.gsplat, [{ url: 'scene/lod-meta.json', format: 'streamed-sog' }]);
        assert.doesNotThrow(() => validateSettings(v3, { strict: true }));
    });

    it('moves the look into one look every camera takes, and keeps the background colour', () => {
        const v3 = importSettings(v2());
        assert.deepStrictEqual(v3.rendering, { highPrecisionRendering: true });
        assert.deepStrictEqual(v3.looks, [{ name: 'Default', tonemapping: 'aces', postEffects }]);
        assert.ok(v3.elements.camera.every((c) => c.look === undefined));
        assert.deepStrictEqual(v3.background, { color: [0.1, 0.2, 0.3] });
    });

    it('puts each camera on a node of its own looking at its target, its focus the distance, camera 0 the home view', () => {
        const v3 = importSettings(v2(), { contentUrl: 'a.sog' });
        assert.deepStrictEqual(v3.elements.camera[0], { node: 1, fov: 70, focus: Math.hypot(1, 1, 3) });
        const place = placeOf(v3, 0);
        assert.deepStrictEqual(place.position, [1, 2, 3]);
        near(place.lookAt, [0, 1, 0]);
    });

    it('turns a camera looking straight down without losing its place', () => {
        const down = [{ initial: { position: [0, 5, 0], target: [0, 0, 0], fov: 50 } }];
        const v3 = importSettings(v2({ cameras: down }));
        near(placeOf(v3, 0).lookAt, [0, 0, 0]);
    });

    it('turns annotations into nodes of their own under a group with the scene\'s annotation camera, each viewed at its depth, minus extras', () => {
        const annotation = {
            position: [0, 0, 0],
            title: 'T',
            text: 'X',
            extras: { a: 1 },
            camera: { initial: { position: [2, 2, 2], target: [1, 1, 1], fov: 50 } }
        };
        const v3 = importSettings(v2({ annotations: [annotation, { ...annotation, position: [1, 0, 0], title: 'U' }] }));
        // nodes: 0 the scene, 1 camera 0's, 2 the idle tour's, under 3, what it looks at, 4 the
        // group, 5 the shared camera's, 6 and 7 the annotations
        assert.deepStrictEqual(v3.nodes[0].children, [1, 3, 4]);
        assert.deepStrictEqual(v3.nodes[4], { name: 'Annotations', children: [5, 6, 7] });
        assert.deepStrictEqual(v3.nodes[6], { transform: { position: [0, 0, 0] } });
        assert.deepStrictEqual(v3.nodes[7], { transform: { position: [1, 0, 0] } });
        // each viewed from v2's eye, orbiting the annotation's depth along the view, in its node's
        // space, with its own fov where it isn't the camera's
        const [t, u] = v3.elements.annotation;
        assert.deepStrictEqual({ ...t, view: null }, { node: 6, title: 'T', text: 'X', view: null });
        assert.deepStrictEqual({ ...u, view: null }, { node: 7, title: 'U', text: 'X', view: null });
        assert.strictEqual(v3.annotationCamera, 2);
        near(t.view.position, [2, 2, 2]);
        near(t.view.target, [0, 0, 0]);
        assert.strictEqual(t.view.fov, 50);
        near(u.view.position, [1, 2, 2]);
        near(u.view.target, [-2 / 3, 1 / 3, 1 / 3]);
        // one camera under the group, at camera 0's pose, where v2's Reset went; arriving as v2's move did
        const { focus, ...camera } = v3.elements.camera[2];
        assert.deepStrictEqual(camera, { node: 5, fov: 70, controls: { mode: 'orbit' }, transition: { type: 'blend' } });
        assert.strictEqual(v3.elements.camera.length, 3);
        assert.strictEqual(v3.nodes[5].name, 'Camera');
        assert.strictEqual(focus, v3.elements.camera[0].focus);
        near(placeOf(v3, 2).lookAt, placeOf(v3, 0).lookAt);
        assert.doesNotThrow(() => validateSettings(v3, { strict: true }));
    });

    it('keeps the authored target for an annotation behind its view, and the camera fov when they match', () => {
        const annotation = {
            position: [3, 3, 3],
            title: 'T',
            text: 'X',
            camera: { initial: { position: [2, 2, 2], target: [1, 1, 1], fov: 70 } }
        };
        const v3 = importSettings(v2({ annotations: [annotation] }));
        assert.deepStrictEqual(v3.elements.annotation[0].view, { position: [-1, -1, -1], target: [-2, -2, -2] });
    });

    it('takes the skybox from the bootstrap url, not the dead background.skyboxUrl', () => {
        const v3 = importSettings(v2({ background: { color: [0, 0, 0], skyboxUrl: 'old.webp' } }), {
            skyboxUrl: 'sky.webp'
        });
        assert.deepStrictEqual(v3.assets.image, [{ url: 'sky.webp' }]);
        assert.deepStrictEqual(v3.background.skybox, { type: 'image', image: 0 });
        assert.strictEqual(
            importSettings(v2({ background: { color: [0, 0, 0], skyboxUrl: 'old.webp' } })).background.skybox,
            undefined
        );
    });

    it('drops soundUrl', () => {
        const v3 = importSettings(v2({ soundUrl: 'music.mp3' }));
        assert.strictEqual(v3.assets.audio, undefined);
        assert.strictEqual(v3.elements.sound, undefined);
    });

    it('names the collision table from the url: .glb is a mesh, anything else voxels', () => {
        const mesh = importSettings(v2(), { collisionUrl: 'https://x/scene.glb?v=2' });
        assert.deepStrictEqual(mesh.assets.mesh, [{ url: 'https://x/scene.glb?v=2' }]);
        assert.deepStrictEqual(mesh.elements.collision, [{ node: 0, mesh: 0 }]);
        const voxel = importSettings(v2(), { collisionUrl: 'scene.voxel.json' });
        assert.deepStrictEqual(voxel.assets.voxel, [{ url: 'scene.voxel.json' }]);
        assert.deepStrictEqual(voxel.elements.collision, [{ node: 0, voxel: 0 }]);
    });

    it('reads each format from the url, or from contentFilename for a data: uri', () => {
        assert.strictEqual(gsplatFormatOf('x/lod-meta.json'), 'streamed-sog');
        assert.strictEqual(gsplatFormatOf('x/scene.sog'), 'sog');
        assert.strictEqual(gsplatFormatOf('x/meta.json'), 'sog');
        // v2 read any other .json as an unbundled SOG too
        assert.strictEqual(gsplatFormatOf('x/scene.json'), 'sog');
        assert.strictEqual(gsplatFormatOf('x/scene.compressed.ply'), 'ply');
        assert.strictEqual(gsplatFormatOf('x/scene.SPZ?sig=1'), 'spz');
        assert.strictEqual(gsplatFormatOf('x/scene.lcc2'), 'lcc2');
        assert.strictEqual(gsplatFormatOf('x/walk.gsaf'), 'gsaf');
        assert.strictEqual(gsplatFormatOf('data:application/octet-stream;base64,AAAA', 'scene.sog'), 'sog');
    });

    it('keeps an extension no format matches, which the strict check rejects', () => {
        const v3 = importSettings(v2(), { contentUrl: 'scene.splat' });
        assert.strictEqual(v3.assets.gsplat[0].format, 'splat');
        assert.doesNotThrow(() => validateSettings(v3));
        assert.throws(() => validateSettings(v3, { strict: true }), /splat format 'splat'/);
    });

    it('turns each track into a controllable animation moving a locked Tour camera that hands over to camera 0, times in seconds', () => {
        const v3 = importSettings(v2({ animTracks: [track({ loopMode: 'none' })], startMode: 'animTrack' }), {
            contentUrl: 'a.sog'
        });
        const [animation] = v3.animations;
        assert.strictEqual(animation.name, 'Tour');
        assert.strictEqual(animation.controllable, true);
        assert.strictEqual(animation.duration, 2);
        assert.strictEqual(animation.loopMode, 'none');
        assert.strictEqual(animation.frameRate, 30);
        // the node the camera looks at moves to the target, the camera's node (its child) moves
        // relative to it, v2's position less the target, and the camera's fov follows, each
        // splined as v2 splined them
        const curve = { duration: 2, loopMode: 'none', interpolation: 'spline', smoothness: 0.5 };
        assert.deepStrictEqual(animation.tracks, [
            { target: { node: 3 }, ...curve, keyframes: { times: [0, 1, 2], values: { position: [0, 0, 0, 1, 1, 1, 2, 2, 2] } } },
            { target: { node: 2 }, ...curve, keyframes: { times: [0, 1, 2], values: { position: [0, 1, 2, 2, 3, 4, 4, 5, 6] } } },
            { target: { camera: 1 }, ...curve, keyframes: { times: [0, 1, 2], values: { fov: [60, 65, 70] } } }
        ]);
        // the Tour rests at the track's first key
        // each named by its node
        const [home, tour] = v3.elements.camera;
        assert.strictEqual(v3.nodes[home.node].name, 'Camera');
        assert.strictEqual(home.name, undefined);
        assert.strictEqual(home.controls, undefined);
        assert.strictEqual(v3.nodes[tour.node].name, 'Tour');
        assert.deepStrictEqual(tour, { node: 2, fov: 60, controls: { modes: [], takeover: 0 } });
        assert.deepStrictEqual(v3.nodes[2].lookAt, { node: 3 });
        assert.strictEqual(v3.nodes[3].name, 'Tour target');
        assert.deepStrictEqual(v3.nodes[3].children, [2]);
        assert.deepStrictEqual(placeOf(v3, 1).position, [0, 1, 2]);
        near(placeOf(v3, 1).lookAt, [0, 0, 0]);
        assert.deepStrictEqual(v3.start, { camera: 1, animations: [0] });
        assert.doesNotThrow(() => validateSettings(v3, { strict: true }));
    });

    it('plays v2 step tracks as splines, as v2 did', () => {
        const v3 = importSettings(v2({ animTracks: [track({ interpolation: 'step' })] }));
        assert.strictEqual(v3.animations[0].tracks[0].interpolation, 'spline');
    });

    it("adds v2's extra second to a repeating track whose last key lands on its duration", () => {
        // the last key, frame 60 at 30 fps, is exactly the 2 s duration: v2 built its looping
        // spline over 3 s (v1.44.0 anim-state.ts), while still wrapping at 2 s
        const v3 = importSettings(v2({ animTracks: [track()] }));
        assert.strictEqual(v3.animations[0].duration, 2);
        assert.strictEqual(v3.animations[0].tracks[0].duration, 3);
        assert.doesNotThrow(() => validateSettings(v3, { strict: true }));
    });

    it('adds no extra second when the last key falls short, or the track does not repeat', () => {
        const short = importSettings(v2({ animTracks: [track({ duration: 3 })] }));
        assert.strictEqual(short.animations[0].tracks[0].duration, 3);
        const once = importSettings(v2({ animTracks: [track({ loopMode: 'pingpong' })] }));
        assert.strictEqual(once.animations[0].tracks[0].duration, 2);
    });

    it('starts the idle animation for startMode default, the bounds not needed', () => {
        const v3 = importSettings(v2({ animTracks: [track()] }));
        assert.deepStrictEqual(v3.start, { camera: 1, animations: [1] });
    });

    // a 2 m cube about (0, 1, 0)
    const bounds = { center: [0, 1, 0], halfExtents: [1, 1, 1] };

    it("generates the idle animation for startMode default, orbiting a camera outside the bounds as v1.44.0's viewer made up", () => {
        const v3 = importSettings(v2({ animTracks: [track()] }), { contentUrl: 'a.sog', bounds });
        // after the authored track, so its index holds
        assert.strictEqual(v3.animations.length, 2);
        const idle = v3.animations[1];
        // its camera path made by the viewer, not keyed: the path is the viewer's to change
        assert.deepStrictEqual(idle, {
            name: 'Idle',
            controllable: true,
            duration: 20,
            loopMode: 'repeat',
            tracks: [{ target: { node: 2 }, generate: 'auto', duration: 20, loopMode: 'repeat' }]
        });
        // from outside the bounds, the orbit: 12 keys on a 20 s loop, moving the tour's node alone
        const t = generatedTrack(v3, idle.tracks[0], () => false);
        assert.deepStrictEqual(t.target, { node: 2 });
        assert.strictEqual(t.duration, 20);
        assert.strictEqual(t.loopMode, 'repeat');
        assert.strictEqual(t.smoothness, 1);
        assert.strictEqual(t.keyframes.times.length, 12);
        // relative to its parent, the target: the first key is where the camera rests, the rest
        // round its parent's origin at that height and distance
        near(t.keyframes.values.position.slice(0, 3), [1, 1, 3]);
        for (let k = 0; k < 12; k++) {
            const [x, y, z] = t.keyframes.values.position.slice(k * 3, k * 3 + 3);
            near([y, Math.hypot(x, z)], [1, Math.hypot(1, 3)]);
        }
        // the tour rests where the orbit starts, at camera 0, and looks where it looks
        assert.deepStrictEqual(placeOf(v3, 1).position, [1, 2, 3]);
        near(placeOf(v3, 1).lookAt, [0, 1, 0]);
        assert.deepStrictEqual(v3.start, { camera: 1, animations: [1] });
        // v2 never offered the authored track it didn't play
        assert.strictEqual(v3.animations[0].controllable, false);
        assert.doesNotThrow(() => validateSettings(v3, { strict: true }));
    });

    it('makes a chosen path whatever the bounds, going round once per the track’s duration', () => {
        const v3 = importSettings(v2(), { contentUrl: 'a.sog', bounds });
        const generated = v3.animations[0].tracks[0];
        const figure8 = generatedTrack(v3, { ...generated, generate: 'figure8' }, () => false);
        assert.strictEqual(figure8.keyframes.times.length, 24);
        const rotate = generatedTrack(v3, { ...generated, duration: 40, loopMode: 'pingpong', generate: 'rotate' }, () => true);
        assert.strictEqual(rotate.keyframes.times.length, 12);
        assert.strictEqual(rotate.duration, 40);
        assert.strictEqual(rotate.loopMode, 'pingpong');
        near([rotate.keyframes.times[1]], [40 / 12]);
        // none for a node that places no camera, or one looking at nothing
        assert.strictEqual(generatedTrack(v3, { ...generated, target: { node: 0 } }, () => true), null);
        assert.strictEqual(generatedTrack(v3, { ...generated, target: { node: 1 } }, () => true), null);
    });

    it('plays a generated path beside keyed tracks on other values, and refuses one that clashes', () => {
        const v3 = importSettings(v2(), { contentUrl: 'a.sog', bounds });
        // a fov track on the tour beside its path: one camera, different values
        const beside = structuredClone(v3);
        beside.animations[0].tracks.push({
            target: { camera: 1 },
            duration: 20,
            loopMode: 'repeat',
            interpolation: 'linear',
            keyframes: { times: [0, 20], values: { fov: [60, 70] } }
        });
        assert.doesNotThrow(() => validateSettings(beside, { strict: true }));
        // a keyed position on the same node clashes with the path
        const clash = structuredClone(v3);
        clash.animations[0].tracks.push({
            target: { node: 2 },
            duration: 20,
            loopMode: 'repeat',
            interpolation: 'linear',
            keyframes: { times: [0], values: { position: [0, 0, 0] } }
        });
        assert.throws(() => validateSettings(clash), /writes position on the same target/);
        // but the node it looks at is free to be keyed: the path, its child, moves with it
        const aimed = structuredClone(v3);
        aimed.animations[0].tracks.push({ ...clash.animations[0].tracks[1], target: { node: 3 } });
        assert.doesNotThrow(() => validateSettings(aimed, { strict: true }));
        // a path on a camera looking at nothing, one the user moves, or on a node with no camera
        const free = structuredClone(v3);
        free.animations[0].tracks[0].target = { node: 1 };
        assert.throws(() => validateSettings(free), /looks at no node/);
        free.nodes[1] = { ...free.nodes[1], transform: { position: [1, 2, 3] }, lookAt: { node: 3 } };
        delete free.elements.camera[0].focus;
        assert.throws(() => validateSettings(free), /which the user moves/);
        const none = structuredClone(v3);
        none.animations[0].tracks[0].target = { node: 0 };
        assert.throws(() => validateSettings(none), /places no camera/);
        // keys on a generated track
        const keyed = structuredClone(v3);
        keyed.animations[0].tracks[0].keyframes = { times: [0], values: {} };
        assert.throws(() => validateSettings(keyed), /has no keyframes/);
    });

    it('leaves only the played track controllable for startMode animTrack', () => {
        const v3 = importSettings(v2({ animTracks: [track(), track({ name: 'Other' })], startMode: 'animTrack' }), {
            contentUrl: 'a.sog'
        });
        assert.deepStrictEqual(
            v3.animations.map((a) => a.controllable),
            [true, false]
        );
    });

    it('traces a figure-8 from a camera inside the bounds', () => {
        const inside = [{ initial: { position: [0.5, 1, 0.5], target: [0, 1, -3], fov: 70 } }];
        const v3 = importSettings(v2({ cameras: inside }), { contentUrl: 'a.sog', bounds });
        assert.strictEqual(v3.animations[0].tracks[0].generate, 'auto');
        assert.strictEqual(generatedTrack(v3, v3.animations[0].tracks[0], () => true).keyframes.times.length, 24);
        assert.deepStrictEqual(v3.start, { camera: 1, animations: [0] });
    });

    it('falls back to the made-up animation for startMode animTrack with no tracks', () => {
        const v3 = importSettings(v2({ startMode: 'animTrack' }), { contentUrl: 'a.sog', bounds });
        assert.strictEqual(v3.animations[0].tracks[0].generate, 'auto');
        assert.deepStrictEqual(v3.start.animations, [0]);
    });

    it('frames the bounds for camera 0 when v2 has no camera, with fov 85, and orbits from there', () => {
        const v3 = importSettings(v2({ cameras: [] }), { contentUrl: 'a.sog', bounds });
        const [camera] = v3.elements.camera;
        // back along (2, 1, 2) by the half diagonal over sin(fov / 2)
        const distance = Math.sqrt(3) / Math.sin((85 / 360) * Math.PI);
        const place = placeOf(v3, 0);
        near(place.position, [(2 * distance) / 3, 1 + distance / 3, (2 * distance) / 3]);
        near(place.lookAt, [0, 1, 0]);
        assert.strictEqual(camera.fov, 85);
        assert.strictEqual(v3.animations[0].tracks[0].generate, 'auto');
        assert.doesNotThrow(() => validateSettings(v3, { strict: true }));
    });

    it('starts no camera animation for GSAF content, still or animated', () => {
        const still = importSettings(v2({ animTracks: [track()], startMode: 'animTrack' }), {
            contentUrl: 'walk.gsaf',
            bounds
        });
        assert.deepStrictEqual(still.start, { camera: 0 });
        assert.strictEqual(still.animations.length, 1);
        assert.strictEqual(still.animations[0].controllable, false);
    });

    it('creates camera 0 from the first key when v2 has no camera and the bounds are unknown', () => {
        const v3 = importSettings(v2({ cameras: [], animTracks: [track()], startMode: 'animTrack' }), {
            contentUrl: 'a.sog'
        });
        assert.deepStrictEqual(v3.elements.camera[0], { node: 1, fov: 60, focus: Math.hypot(0, 1, 2) });
        assert.strictEqual(v3.nodes[1].name, 'Camera');
        const place = placeOf(v3, 0);
        assert.deepStrictEqual(place.position, [0, 1, 2]);
        near(place.lookAt, [0, 0, 0]);
        assert.strictEqual(v3.start.camera, 1);
        assert.doesNotThrow(() => validateSettings(v3, { strict: true }));
    });

    it('gives an animated GSAF a controllable animation with a linear repeating time track, and starts it', () => {
        const v3 = importSettings(v2({ animTracks: [track()], startMode: 'animTrack' }), {
            contentUrl: 'walk.gsaf',
            gsafDuration: 4.5
        });
        // after the camera tracks, so their indices hold
        assert.strictEqual(v3.animations.length, 2);
        assert.deepStrictEqual(v3.animations[1], {
            name: 'Sequence',
            controllable: true,
            duration: 4.5,
            loopMode: 'repeat',
            tracks: [
                {
                    target: { splat: 0 },
                    duration: 4.5,
                    loopMode: 'repeat',
                    interpolation: 'linear',
                    keyframes: { times: [0, 4.5], values: { time: [0, 4.5] } }
                }
            ]
        });
        assert.deepStrictEqual(v3.start, { camera: 0, animations: [1] });
        assert.doesNotThrow(() => validateSettings(v3, { strict: true }));
    });

    it('gives a GSAF no animation without a duration: a still sequence shows its first frame', () => {
        const v3 = importSettings(v2(), { contentUrl: 'walk.gsaf' });
        assert.strictEqual(v3.animations, undefined);
        assert.deepStrictEqual(v3.start, { camera: 0 });
    });

    it('depends only on its inputs and does not mutate the document', () => {
        const doc = v2({ animTracks: [track()], soundUrl: 's.mp3' });
        const before = structuredClone(doc);
        const a = importSettings(doc, { contentUrl: 'a.sog', skyboxUrl: 'b.webp' });
        const b = importSettings(doc, { contentUrl: 'a.sog', skyboxUrl: 'b.webp' });
        assert.deepStrictEqual(doc, before);
        assert.deepStrictEqual(a, b);
        // and shares no arrays with it
        a.nodes[1].transform.position[0] = 99;
        a.animations[0].tracks[1].keyframes.values.position[0] = 99;
        a.looks[0].postEffects.grading.tint[0] = 99;
        assert.deepStrictEqual(doc, before);
    });
});

describe('validateSettings with v3', () => {
    const doc = () => ({
        version: 3,
        assets: { gsplat: [{ url: 'a.sog', format: 'sog' }] },
        rendering: { highPrecisionRendering: false },
        looks: [
            {
                tonemapping: 'linear',
                postEffects: {
                    sharpness: { enabled: false, amount: 0 },
                    bloom: { enabled: false, intensity: 0.1, blurLevel: 2 },
                    grading: { enabled: false, brightness: 1, contrast: 1, saturation: 1, tint: [1, 1, 1] },
                    vignette: { enabled: false, intensity: 0.5, inner: 0.3, outer: 0.75, curvature: 1 },
                    fringing: { enabled: false, intensity: 0.5 }
                }
            }
        ],
        background: { color: [0, 0, 0] },
        nodes: [{}],
        elements: {
            splat: [{ node: 0, gsplat: 0 }],
            camera: [{ node: 0, fov: 60, focus: 1 }]
        },
        start: { camera: 0 }
    });

    it('accepts a v3 document and passes it through importSettings unchanged', () => {
        const d = doc();
        assert.doesNotThrow(() => validateSettings(d, { strict: true }));
        assert.strictEqual(importSettings(d), d);
    });

    it('applies the strict check only when asked', () => {
        const d = doc();
        d.elements.light = [{ node: 0 }];
        assert.doesNotThrow(() => validateSettings(d));
        assert.throws(() => validateSettings(d, { strict: true }), /element type 'light'/);
    });

    it('rejects a splat scene with no start camera', () => {
        const d = doc();
        delete d.start;
        assert.throws(() => validateSettings(d), /start\.camera is required/);
    });
});

// A node's rotation keys are Euler degrees, each angle interpolated on its own, as far as they say
describe('node rotation tracks', () => {
    const track = (rotation, interpolation = 'linear') => ({
        target: { node: 0 },
        duration: 2,
        loopMode: 'none',
        interpolation,
        keyframes: { times: [0, 2], values: { rotation } }
    });

    it('halfway between 0° and 90° about y is 45°', () => {
        const [mid] = sampleTrack(track([0, 0, 0, 0, 90, 0]), [1]);
        assert.deepEqual(mid.rotation, [0, 45, 0]);
    });

    it('turns once round between 0° and 360°, not standing still', () => {
        const samples = sampleTrack(track([0, 0, 0, 0, 360, 0]), [0.5, 1, 1.5]);
        assert.deepEqual(samples.map((s) => s.rotation[1]), [90, 180, 270]);
    });

    it('turns twice round between 0° and 720°', () => {
        const [mid] = sampleTrack(track([0, 0, 0, 0, 720, 0]), [1]);
        assert.equal(mid.rotation[1], 360);
    });

    it('takes the long way when the keys say so', () => {
        // 10° to 350° is 340° on, not 20° back
        const [mid] = sampleTrack(track([0, 10, 0, 0, 350, 0]), [1]);
        assert.equal(mid.rotation[1], 180);
    });
});

