import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

// Tests run against the built artifact. Run `npm run build` first (`npm test` does both).
import { AnimationPlayer, shapeContains, shapeDistance } from '../build/runtime-modules.js';

describe('shapeContains', () => {
    const inside = (volume, points) => points.map(([x, y, z]) => shapeContains(volume, x, y, z));

    it('a box: within its half extents on every axis, the surface included', () => {
        const box = { node: 0, shape: 'box', halfExtents: [1, 2, 3] };
        assert.deepEqual(
            inside(box, [
                [0, 0, 0],
                [1, 2, 3],
                [-0.9, 1.9, -2.9],
                [1.01, 0, 0],
                [0, -2.01, 0],
                [0, 0, 3.01]
            ]),
            [true, true, true, false, false, false]
        );
    });

    it('a sphere: within its radius', () => {
        const sphere = { node: 0, shape: 'sphere', radius: 2 };
        assert.deepEqual(
            inside(sphere, [
                [0, 0, 0],
                [2, 0, 0],
                [1.15, 1.15, 1.15],
                [1.2, 1.2, 1.2]
            ]),
            [true, true, true, false]
        );
    });

    it('a cylinder: along +Y, its height the whole height', () => {
        const cylinder = { node: 0, shape: 'cylinder', radius: 1, height: 4 };
        assert.deepEqual(
            inside(cylinder, [
                [0, 2, 0],
                [0.7, -1.9, 0.7],
                [0, 2.01, 0],
                [0.8, 0, 0.8]
            ]),
            [true, true, false, false]
        );
    });

    it('a capsule: its caps within its height, rounded', () => {
        const capsule = { node: 0, shape: 'capsule', radius: 1, height: 4 };
        assert.deepEqual(
            inside(capsule, [
                [0, 2, 0], // the tip of the top cap
                [0, -2, 0],
                [1, 1, 0], // the side, where the cap meets it
                [0.9, 1.9, 0], // the bounding cylinder's corner, outside the cap
                [0, 2.01, 0]
            ]),
            [true, true, true, false, false]
        );
    });

    it('a capsule shorter than its two caps is a sphere', () => {
        const capsule = { node: 0, shape: 'capsule', radius: 1, height: 0.5 };
        assert.deepEqual(
            inside(capsule, [
                [0, 1, 0],
                [0, -1, 0],
                [0.75, 0.6, 0],
                [0, 1.01, 0]
            ]),
            [true, true, true, false]
        );
    });

    it('a cone: its base at -height / 2, its apex at +height / 2', () => {
        const cone = { node: 0, shape: 'cone', radius: 1, height: 2 };
        assert.deepEqual(
            inside(cone, [
                [0.99, -1, 0], // the base's rim
                [0, 1, 0], // the apex
                [0.4, 0, 0], // halfway up, the radius is a half
                [0.6, 0, 0],
                [0.2, 0.9, 0],
                [0, -1.01, 0]
            ]),
            [true, true, true, false, false, false]
        );
    });

    it('an unknown shape contains nothing', () => {
        assert.equal(shapeContains({ node: 0, shape: 'torus' }, 0, 0, 0), false);
    });
});

describe('shapeDistance', () => {
    const shapes = [
        { node: 0, shape: 'box', halfExtents: [1, 2, 3] },
        { node: 0, shape: 'sphere', radius: 2 },
        { node: 0, shape: 'cylinder', radius: 1, height: 4 },
        { node: 0, shape: 'capsule', radius: 1, height: 4 },
        { node: 0, shape: 'cone', radius: 1.5, height: 3 }
    ];

    it('is 0 or less exactly where the volume contains the point, away from the surface', () => {
        // a fixed pseudo-random spread over the shapes and around them
        let seed = 1;
        const random = () => {
            seed = (seed * 16807) % 2147483647;
            return seed / 2147483647;
        };
        for (const volume of shapes) {
            for (let i = 0; i < 2000; i++) {
                const [x, y, z] = [random() * 8 - 4, random() * 8 - 4, random() * 8 - 4];
                const d = shapeDistance(volume, x, y, z);
                if (Math.abs(d) < 1e-6) continue;
                assert.equal(d <= 0, shapeContains(volume, x, y, z), `${volume.shape} at ${x}, ${y}, ${z}: ${d}`);
            }
        }
    });

    it('is the distance to the surface', () => {
        const [box, sphere, cylinder, capsule, cone] = shapes;
        assert.equal(shapeDistance(box, 0, 0, 0), -1);
        assert.equal(shapeDistance(box, 2, 0, 0), 1);
        assert.equal(shapeDistance(box, 4, 6, 3), 5);
        assert.equal(shapeDistance(sphere, 0, 3, 0), 1);
        assert.equal(shapeDistance(sphere, 0, 0, 0), -2);
        assert.equal(shapeDistance(cylinder, 0, 3, 0), 1);
        assert.equal(shapeDistance(cylinder, 3, 0, 0), 2);
        assert.equal(shapeDistance(capsule, 0, 4, 0), 2);
        assert.equal(shapeDistance(capsule, 2, 0, 0), 1);
        // the cone's apex is at +1.5, its base at -1.5
        assert.ok(Math.abs(shapeDistance(cone, 0, 2.5, 0) - 1) < 1e-9);
        assert.ok(Math.abs(shapeDistance(cone, 0, -2.5, 0) - 1) < 1e-9);
    });

    it('is Infinity for an unknown shape', () => {
        assert.equal(shapeDistance({ node: 0, shape: 'torus' }, 0, 0, 0), Infinity);
    });
});

describe('AnimationPlayer', () => {
    const track = (target, values, duration = 2) => ({
        target,
        duration,
        loopMode: 'none',
        interpolation: 'linear',
        keyframes: { times: [0, duration], values }
    });
    const animation = (fields) => ({ controllable: false, duration: 2, loopMode: 'none', tracks: [], ...fields });
    // a player recording what it writes, reading back the last value written
    const recorder = (read = () => null) => {
        const written = [];
        const player = new AnimationPlayer((target, name, value) => written.push({ target, name, value }), read);
        const last = (name) => written.findLast((w) => w.name === name)?.value;
        return { player, written, last };
    };
    const steps = (player, dt, n) => {
        for (let i = 0; i < n; i++) player.update(dt);
    };

    describe('the view', () => {
        const move = (node) => ({
            target: { node },
            duration: 2,
            loopMode: 'none',
            interpolation: 'linear',
            keyframes: { times: [0, 2], values: { position: [0, 0, 0, 1, 0, 0], lookAt: [0, 0, -1, 1, 0, -1] } }
        });

        it('follows the camera whose node the newest animation moves', () => {
            const { player, last } = recorder();
            // camera 0 on node 3, camera 1 on node 4; node 5 places no camera
            player.setAnimations([animation({ tracks: [move(3)] }), animation({ tracks: [move(5)] })], true, [3, 4]);
            assert.equal(player.viewCamera, null);
            player.play(1);
            assert.equal(player.viewCamera, null, 'moving a node with no camera doesn’t take the view');
            player.play(0);
            assert.equal(player.viewCamera, 0);
            player.update(1);
            assert.deepEqual(last('position'), [0.5, 0, 0], 'the node moves as any node does');
            player.stop(0);
            assert.equal(player.viewCamera, null);
        });
    });

    describe('a splat’s visible', () => {
        const visible = (interpolation, times, values) => ({
            target: { splat: 0 },
            duration: 4,
            loopMode: 'none',
            interpolation,
            keyframes: { times, values: { visible: values } }
        });

        it('comes with the seconds since it switched, on seek as in play', () => {
            const { player, last } = recorder();
            player.setAnimations([animation({ duration: 4, tracks: [visible('step', [0, 1, 2, 3], [0, 1, 1, 0])] })], true);
            player.play(0);
            player.seek(0, 0.5);
            assert.deepEqual(last('visible'), [0, Infinity], 'not switched by then');
            player.seek(0, 2.5);
            assert.deepEqual(last('visible'), [1, 1.5], 'a key with the same value is no switch');
            player.update(0.75);
            assert.deepEqual(last('visible'), [0, 0.25]);
        });

        it('switches a ramp where it crosses 0.5, and a cut at its key', () => {
            const { player, last } = recorder();
            const ramp = visible('linear', [0, 2, 2, 4], [0, 1, 0, 0]);
            player.setAnimations([animation({ duration: 4, tracks: [ramp] })], true);
            player.play(0);
            player.seek(0, 1.5);
            assert.equal(last('visible')[1], 0.5);
            player.seek(0, 3);
            assert.deepEqual(last('visible'), [0, 1]);
        });
    });

    describe('markers', () => {
        const markers = [{ time: 0 }, { time: 1 }, { time: 2 }].map((m) => ({ ...m, actions: [] }));

        it('fire as playback passes them, a marker at 0 on starting, then the end', () => {
            const { player } = recorder();
            const fired = [];
            player.onMarker = (index, marker) => fired.push(`marker ${index}.${marker}`);
            player.onEnd = (index) => fired.push(`end ${index}`);
            player.setAnimations([animation({ markers })], true);
            player.play(0);
            player.update(0.5);
            assert.deepEqual(fired, ['marker 0.0']);
            steps(player, 0.5, 4);
            assert.deepEqual(fired, ['marker 0.0', 'marker 0.1', 'marker 0.2', 'end 0']);
        });

        it('never on seek, nor once a seek has jumped past them', () => {
            const { player } = recorder();
            const fired = [];
            player.onMarker = (index, marker) => fired.push(marker);
            player.setAnimations([animation({ markers })], true);
            player.play(0);
            player.seek(0, 1.5);
            player.update(0.25);
            assert.deepEqual(fired, []);
            player.update(0.5);
            assert.deepEqual(fired, [2]);
        });

        it('fire on each loop of a repeating clock', () => {
            const { player } = recorder();
            const fired = [];
            player.onMarker = (index, marker) => fired.push(marker);
            player.setAnimations(
                [animation({ duration: 1, loopMode: 'repeat', markers: [{ time: 0.5, actions: [] }] })],
                true
            );
            player.play(0);
            steps(player, 0.3, 7);
            assert.equal(fired.length, 2);
        });

        it('fire going out and coming back on a pingpong clock, once at its far end', () => {
            const { player } = recorder();
            const fired = [];
            player.onMarker = (index, marker) => fired.push(marker);
            player.setAnimations(
                [
                    animation({
                        duration: 1,
                        loopMode: 'pingpong',
                        markers: [
                            { time: 0.25, actions: [] },
                            { time: 1, actions: [] }
                        ]
                    })
                ],
                true
            );
            player.play(0);
            steps(player, 0.1, 19);
            assert.deepEqual(fired, [0, 1, 0]);
        });

        it('a paused animation passes none', () => {
            const { player } = recorder();
            const fired = [];
            player.onMarker = (index, marker) => fired.push(marker);
            player.setAnimations([animation({ markers })], true);
            player.play(0);
            player.update(0.1);
            player.pause(0);
            steps(player, 0.5, 4);
            assert.deepEqual(fired, [0]);
        });
    });

    describe('set', () => {
        const opacityTrack = track({ splat: 0 }, { opacity: [1, 0] });

        it('writes at once without a duration', () => {
            const { player, last } = recorder();
            player.set({ splat: 0 }, { opacity: [0.25] });
            assert.deepEqual(last('opacity'), [0.25]);
        });

        it('moves from the value the scene shows over its duration', () => {
            const { player, last } = recorder(() => [1]);
            player.set({ splat: 0 }, { opacity: [0] }, 1);
            player.update(0.25);
            assert.deepEqual(last('opacity'), [0.75]);
            steps(player, 0.25, 3);
            assert.deepEqual(last('opacity'), [0]);
            // done: it writes no more
            const advanced = player.update(0.25);
            assert.equal(advanced, false);
        });

        it('jumps to a value the scene can’t read', () => {
            const { player, last } = recorder(() => null);
            player.set({ splat: 0 }, { opacity: [0.5] }, 1);
            assert.deepEqual(last('opacity'), [0.5]);
        });

        it('turns a quaternion the shorter way, keeping it unit length', () => {
            const { player, last } = recorder(() => [0, 0, 0, 1]);
            const half = Math.SQRT1_2;
            // the same rotation as [0, half, 0, half], given the long way round
            player.set({ node: 0 }, { rotation: [0, -half, 0, -half] }, 1);
            player.update(0.5);
            const q = last('rotation');
            assert.ok(Math.abs(Math.hypot(...q) - 1) < 1e-9);
            assert.ok(q[1] > 0 && q[3] > 0, JSON.stringify(q));
        });

        it('is the newest writer: an animation writing the value stops until it restarts', () => {
            const { player, written, last } = recorder(() => [1]);
            player.setAnimations([animation({ tracks: [opacityTrack] })], true);
            player.play(0);
            player.update(0.5);
            player.set({ splat: 0 }, { opacity: [1] });
            const count = written.length;
            player.update(0.5);
            assert.equal(written.length, count, 'the animation no longer writes it');
            player.stop(0);
            player.play(0);
            assert.deepEqual(last('opacity'), [1], 'restarting takes it back, from its start');
            player.update(1);
            assert.deepEqual(last('opacity'), [0.5]);
        });

        it('a moving value stops when an animation takes it back', () => {
            const { player, last } = recorder(() => [1]);
            player.setAnimations([animation({ tracks: [opacityTrack] })], true);
            player.set({ splat: 0 }, { opacity: [0] }, 2);
            player.update(0.5);
            assert.deepEqual(last('opacity'), [0.75]);
            player.play(0);
            player.update(1);
            assert.deepEqual(last('opacity'), [0.5], 'the animation’s, not the set’s');
        });

        it('sets a camera’s fov and fade, and a node’s look-at point', () => {
            const { player, written } = recorder();
            player.set({ camera: 0 }, { fov: [40], fade: [1] });
            player.set({ node: 1 }, { lookAt: [0, 0, 0] });
            assert.deepEqual(
                written.map((w) => w.name),
                ['fov', 'fade', 'lookAt']
            );
        });

        it('owns a node’s rotation and look-at point as one value', () => {
            const { player, written } = recorder();
            const turn = {
                target: { node: 1 },
                duration: 1,
                loopMode: 'none',
                interpolation: 'linear',
                keyframes: { times: [0, 1], values: { rotation: [0, 0, 0, 1, 0, 0, 0, 1] } }
            };
            player.setAnimations([animation({ tracks: [turn] })], true);
            player.play(0);
            player.set({ node: 1 }, { lookAt: [0, 0, 0] });
            const count = written.length;
            player.update(0.5);
            assert.equal(written.length, count, 'the set took the node’s turn from the animation');
        });

        it('a reset forgets every set', () => {
            const { player, written } = recorder(() => [1]);
            player.set({ splat: 0 }, { opacity: [0] }, 1);
            player.setAnimations([], true);
            const count = written.length;
            player.update(0.5);
            assert.equal(written.length, count);
        });
    });
});
