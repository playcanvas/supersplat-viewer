import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

// Tests run against the built artifact. Run `npm run build` first (`npm test` does both).
import { decodeVoxel, decodeVoxelLighting, readZip, voxelCollision } from '../build/runtime-modules.js';

// The voxel format's conformance fixtures (splat-transform spec/voxel/fixtures, copied here): a
// reader passes one when every voxel in the grid, and one beyond each face, is solid as its
// expected file lists (and as `outside` says beyond the grid)
const dir = new URL('./fixtures/voxel/', import.meta.url);
const bytes = (name) => new Uint8Array(readFileSync(new URL(name, dir)));

// a fixture's files: the metadata, binary and lighting binary, from a pair or a bundle
const filesOf = async (expected) => {
    const entries = expected.files[0].endsWith('.voxel') ? await readZip(bytes(expected.files[0])) : null;
    const file = (suffix) => {
        if (entries) return [...entries].find(([name]) => name.endsWith(suffix))?.[1];
        const name = expected.files.find((f) => f.endsWith(suffix));
        return name ? bytes(name) : undefined;
    };
    return {
        metadata: JSON.parse(new TextDecoder().decode(file('.voxel.json'))),
        bin: file('.voxel.bin'),
        lightBin: file('.voxel.light.bin')
    };
};

// every voxel of a grid, and one beyond each face, against the listed solid voxels
const assertSolids = (collision, blocks, solidVoxels, outsideSolid, label) => {
    const solid = new Set(solidVoxels.map((v) => v.join(',')));
    const [nx, ny, nz] = blocks.map((b) => b * 4);
    let mismatches = 0;
    for (let z = -1; z <= nz; z++) {
        for (let y = -1; y <= ny; y++) {
            for (let x = -1; x <= nx; x++) {
                const inside = x >= 0 && y >= 0 && z >= 0 && x < nx && y < ny && z < nz;
                const expected = inside ? solid.has(`${x},${y},${z}`) : outsideSolid;
                if (collision.isVoxelSolid(x, y, z) !== expected) mismatches++;
            }
        }
    }
    assert.equal(mismatches, 0, `${label}: ${mismatches} voxels differ`);
};

const fixtures = readdirSync(dir)
    .filter((f) => f.endsWith('.expected.json'))
    .map((f) => JSON.parse(readFileSync(new URL(f, dir), 'utf8')));

describe('voxel fixtures', () => {
    for (const expected of fixtures) {
        it(`${expected.files[0]}: ${expected.description}`, async () => {
            const { metadata, bin } = await filesOf(expected);
            const grid = decodeVoxel(metadata, bin);
            assert.deepEqual(grid.blocks, expected.blocks);
            assert.equal(grid.voxelSize, expected.voxelSize);
            assert.deepEqual(
                grid.gridMin,
                expected.originBlock.map((b) => b * 4 * expected.voxelSize)
            );
            assert.equal(grid.outside, expected.outside);
            assert.equal(grid.flipXY, false);
            const collision = voxelCollision(grid);
            assertSolids(collision, expected.blocks, expected.solidVoxels, expected.outside === 'solid', 'collision');
        });
    }

    it('lighting: the lighting grid, its colours and its distant map', async () => {
        const expected = fixtures.find((f) => f.lighting);
        const { metadata, bin, lightBin } = await filesOf(expected);
        const grid = decodeVoxel(metadata, bin);
        assert.ok(grid.lighting, 'the metadata names the lighting');
        const lighting = decodeVoxelLighting(grid.lighting, lightBin);
        const { blocks, originBlock } = expected.lighting;
        assert.deepEqual(lighting.blocks, blocks);
        assert.deepEqual(lighting.originBlock, originBlock);

        // its octree reads as the collision one does, with outside empty
        const lit = voxelCollision({
            ...grid,
            outside: 'empty',
            blocks: lighting.blocks,
            treeDepth: lighting.treeDepth,
            nodes: lighting.nodes,
            leafData: lighting.leafData
        });
        assertSolids(lit, blocks, expected.lighting.solidVoxels, false, 'lighting');

        assert.equal(lighting.keys.length, expected.lighting.colors.length);
        for (const { block, rgbp } of expected.lighting.colors) {
            const key = block[0] + blocks[0] * (block[1] + blocks[1] * block[2]);
            const i = lighting.keys.indexOf(key);
            assert.ok(i >= 0, `block ${block} is coloured`);
            assert.deepEqual([...lighting.colors.subarray(i * 4, i * 4 + 4)], rgbp, `block ${block}`);
        }

        const { size, texels } = expected.lighting.distant;
        assert.equal(lighting.distant.size, size);
        for (const { i, j, rgbp } of texels) {
            const o = (j * size + i) * 4;
            assert.deepEqual([...lighting.distant.data.subarray(o, o + 4)], rgbp, `texel ${i}, ${j}`);
        }
    });

    it('rejects a binary of the wrong size, an unknown frame and an unknown major version', async () => {
        const { metadata, bin } = await filesOf(fixtures.find((f) => f.files[0] === 'two-level.voxel.json'));
        assert.throws(() => decodeVoxel(metadata, bin.subarray(2)), /different exports/);
        assert.throws(() => decodeVoxel({ ...metadata, frame: 'colmap' }, bin), /Unknown voxel frame/);
        assert.throws(() => decodeVoxel({ ...metadata, version: '3.0' }, bin), /Unsupported voxel version/);
        assert.doesNotThrow(() => decodeVoxel({ ...metadata, version: '2.10' }, bin));
    });
});

// A grid of one empty block (4 voxels a side, of 1 unit) at the origin, solid or free outside
const room = (outside) =>
    voxelCollision({
        version: '2.0',
        flipXY: false,
        outside,
        voxelSize: 1,
        gridMin: [0, 0, 0],
        blocks: [1, 1, 1],
        treeDepth: 1,
        nodes: new Uint32Array(0),
        leafData: new Uint32Array(0),
        lighting: null
    });

describe('voxel collision outside the grid', () => {
    it('free outside: rays leave, and nothing pushes', () => {
        const c = room('empty');
        assert.equal(c.queryRay(2, 2, 2, 1, 0, 0, 10), null);
        assert.equal(c.querySphere(3.8, 2, 2, 0.5, { x: 0, y: 0, z: 0 }), false);
    });

    it('solid outside: a ray hits the grid edge, or where it starts outside', () => {
        const c = room('solid');
        assert.deepEqual(c.queryRay(2, 2, 2, 1, 0, 0, 10), { x: 4, y: 2, z: 2, exit: false });
        assert.equal(c.queryRay(2, 2, 2, 1, 0, 0, 1), null, 'out of reach');
        assert.deepEqual(c.queryRay(-1, 2, 2, 1, 0, 0, 10), { x: -1, y: 2, z: 2, exit: false });
    });

    it('solid outside: a ray looking for free space finds it inside the grid, never past it', () => {
        const c = room('solid');
        assert.deepEqual(c.queryRay(-1, 2, 2, 1, 0, 0, 10, true), { x: 0, y: 2, z: 2, exit: true });
        assert.equal(c.queryRay(-1, 9, 2, 1, 0, 0, 10, true), null, 'misses the grid');
    });

    it('solid outside: a sphere at the edge is pushed back in, and reads see solid', () => {
        const c = room('solid');
        const push = { x: 0, y: 0, z: 0 };
        assert.equal(c.querySphere(3.8, 2, 2, 0.5, push), true);
        assert.ok(push.x < 0 && Math.abs(push.y) < 1e-9 && Math.abs(push.z) < 1e-9, JSON.stringify(push));
        assert.equal(c.isVoxelSolid(-1, 0, 0), true);
        assert.equal(c.isVoxelSolid(0, 0, 0), false);
        const block = new Uint32Array(2);
        c.readBlock(1, 0, 0, block);
        assert.deepEqual([...block], [0xffffffff, 0xffffffff]);
    });
});
