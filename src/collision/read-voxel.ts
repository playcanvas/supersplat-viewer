// Reading voxel files (spec/voxel/voxel-format.md in splat-transform, whose readVoxel is the
// reference decoder): versions 2.x and 1.1, the legacy 1.0, and the .voxel bundle.

/** In-memory node marking a solid node: child mask 0xFF, offset 0. */
const SOLID_NODE = 0xff000000 >>> 0;

/** What to assume for points outside the grid. */
type VoxelOutside = 'empty' | 'solid';

/** Type of an octree's root in a v2 file. */
type VoxelRoot = 'empty' | 'solid' | 'interior';

/**
 * A v2 file's `lighting` metadata: a second octree at the collision grid's voxel size, a colour per
 * block a ray can hit and an optional distant map, all in `.voxel.light.bin`.
 */
type VoxelLightingInfo = {
    originBlock: [number, number, number];
    blocks: [number, number, number];
    root: VoxelRoot;
    numInteriorNodes: number;
    numMixedLeaves: number;
    numNodes: number;
    color: { codec: 'rgbp'; count: number };
    distant: { codec: 'rgbp'; mapping: 'octahedral'; size: number } | null;
    byteLength: number;
};

/**
 * A decoded voxel grid, in the in-memory layout every version shares: `nodes` holds a u32 per node
 * in breadth-first order (an interior node's child mask in the top 8 bits and its first child's
 * index below, {@link SOLID_NODE} for a solid node, a mixed leaf's index into `leafData`), and
 * `leafData` a `lo, hi` pair (the 4×4×4 voxel mask) per mixed leaf.
 */
type VoxelGrid = {
    /** The file's version string. */
    version: string;
    /** Legacy 1.0 data, whose x and y are negated relative to the scene. */
    flipXY: boolean;
    /** What to assume outside the grid. */
    outside: VoxelOutside;
    /** Voxel edge length in world units. */
    voxelSize: number;
    /** The grid's minimum corner in world units. */
    gridMin: [number, number, number];
    /** The grid's size in blocks of 4×4×4 voxels. */
    blocks: [number, number, number];
    /** Octree depth in block levels. */
    treeDepth: number;
    nodes: Uint32Array;
    leafData: Uint32Array;
    /** The file's lighting metadata (v2), whose data is in `.voxel.light.bin`; null without. */
    lighting: VoxelLightingInfo | null;
    /** Fetches and decodes the lighting, when the file was loaded with {@link loadVoxel} and has it. */
    fetchLighting?: () => Promise<VoxelLighting>;
};

/** A decoded `.voxel.light.bin`. */
type VoxelLighting = {
    /** Lighting grid minimum corner in blocks. */
    originBlock: [number, number, number];
    /** Lighting grid size in blocks. */
    blocks: [number, number, number];
    /** Octree depth in block levels. */
    treeDepth: number;
    nodes: Uint32Array;
    leafData: Uint32Array;
    /** Sorted block keys `bx + nbx * (by + nby * bz)`, local to the lighting grid. */
    keys: Uint32Array;
    /** RGBP colours, 4 bytes per key. */
    colors: Uint8Array;
    /** Octahedral distant map, `size² × 4` RGBP bytes (all zero = uncovered), or null. */
    distant: { size: number; data: Uint8Array } | null;
};

const popcount8 = (v: number) => {
    v -= (v >> 1) & 0x55;
    v = (v & 0x33) + ((v >> 2) & 0x33);
    return (v + (v >> 4)) & 0x0f;
};

// the smallest depth d >= 1 with 2^d blocks spanning the largest axis
const treeDepthOf = (blocks: ArrayLike<number>) => {
    const max = Math.max(blocks[0], blocks[1], blocks[2]);
    let depth = 1;
    while (2 ** depth < max) depth++;
    return depth;
};

// "major.minor" as integers, never a float ("2.10" is newer than "2.9"); a missing version is 1.0
const parseVersion = (version: unknown): [number, number] => {
    if (version === undefined) return [1, 0];
    const m = typeof version === 'string' ? /^(\d+)\.(\d+)$/.exec(version) : null;
    if (!m) throw new Error(`Invalid voxel version ${JSON.stringify(version)}`);
    return [parseInt(m[1], 10), parseInt(m[2], 10)];
};

// little-endian u32s over bytes, a view where the offset is aligned, else a copy
const u32s = (bytes: Uint8Array, byteOffset: number, length: number) => {
    const start = bytes.byteOffset + byteOffset;
    if (start % 4 === 0) return new Uint32Array(bytes.buffer, start, length);
    return new Uint32Array(bytes.slice(byteOffset, byteOffset + length * 4).buffer);
};

const triple = (v: unknown, name: string): [number, number, number] => {
    if (!Array.isArray(v) || v.length < 3 || !v.slice(0, 3).every((n) => Number.isInteger(n))) {
        throw new Error(`Voxel ${name} must be three integers`);
    }
    return [v[0], v[1], v[2]];
};

// The node array from a v2 topology: 2 bytes per interior node in breadth-first order, its child
// mask then the mask of its children that are solid. A present child that isn't solid is a mixed
// leaf at block level and an interior node above it.
const decodeTopology = (
    topology: Uint8Array,
    numInteriorNodes: number,
    numNodes: number,
    numMixedLeaves: number,
    treeDepth: number
) => {
    const nodes = new Uint32Array(numNodes);
    const pos = new Uint32Array(numInteriorNodes);
    const level = new Uint8Array(numInteriorNodes);
    level[0] = treeDepth;
    let interior = 1;
    let next = 1;
    let leaf = 0;
    for (let k = 0; k < numInteriorNodes; k++) {
        if (k >= interior) throw new Error('Voxel topology has more interior nodes than the tree references');
        const childMask = topology[k * 2];
        const solidMask = topology[k * 2 + 1];
        if (childMask === 0 || (solidMask & ~childMask) !== 0) throw new Error(`Invalid voxel node ${k}`);
        if (next + popcount8(childMask) > numNodes) throw new Error('Voxel topology exceeds numNodes');
        nodes[pos[k]] = ((childMask << 24) | next) >>> 0;
        for (let o = 0; o < 8; o++) {
            if (!(childMask & (1 << o))) continue;
            const p = next++;
            if (solidMask & (1 << o)) {
                nodes[p] = SOLID_NODE;
            } else if (level[k] === 1) {
                nodes[p] = leaf++;
            } else {
                if (interior >= numInteriorNodes)
                    throw new Error('Voxel tree references more interior nodes than stored');
                pos[interior] = p;
                level[interior++] = level[k] - 1;
            }
        }
    }
    if (next !== numNodes || leaf !== numMixedLeaves || interior !== numInteriorNodes) {
        throw new Error('Voxel topology does not match its counts');
    }
    return nodes;
};

// An octree's node array from its root type, counts and topology bytes
const decodeOctree = (
    root: VoxelRoot,
    counts: { numInteriorNodes: number; numMixedLeaves: number; numNodes: number },
    topology: Uint8Array,
    treeDepth: number
) => {
    const { numInteriorNodes, numMixedLeaves, numNodes } = counts;
    if (root === 'empty' || root === 'solid') {
        const n = root === 'solid' ? 1 : 0;
        if (numNodes !== n || numInteriorNodes !== 0 || numMixedLeaves !== 0) {
            throw new Error(`Voxel ${root} root with unexpected counts`);
        }
        return new Uint32Array(n).fill(SOLID_NODE);
    }
    if (root !== 'interior' || numInteriorNodes === 0) throw new Error(`Invalid voxel root ${JSON.stringify(root)}`);
    return decodeTopology(topology, numInteriorNodes, numNodes, numMixedLeaves, treeDepth);
};

// the v1.x fields read
type MetadataV1 = {
    version?: string;
    gridBounds: { min: number[]; max: number[] };
    voxelResolution: number;
    treeDepth: number;
    nodeCount: number;
    leafDataCount: number;
};

// the v2 fields read
type MetadataV2 = {
    version: string;
    frame: string;
    outside: string;
    voxelSize: number;
    originBlock: number[];
    blocks: number[];
    root: VoxelRoot;
    numInteriorNodes: number;
    numMixedLeaves: number;
    numNodes: number;
    binByteLength: number;
    lighting?: VoxelLightingInfo;
};

const decodeV2 = (meta: MetadataV2, bin: Uint8Array): VoxelGrid => {
    if (meta.frame !== 'playcanvas') throw new Error(`Unknown voxel frame ${JSON.stringify(meta.frame)}`);
    if (meta.outside !== 'empty' && meta.outside !== 'solid') {
        throw new Error(`Invalid voxel outside ${JSON.stringify(meta.outside)}`);
    }
    if (bin.byteLength !== meta.binByteLength) {
        throw new Error(
            `The voxel binary is ${bin.byteLength} bytes where its metadata expects ${meta.binByteLength}: ` +
                'the two files are probably from different exports'
        );
    }
    const masksBytes = meta.numMixedLeaves * 8;
    if (masksBytes + meta.numInteriorNodes * 2 !== bin.byteLength) {
        throw new Error('Voxel counts do not match the binary size');
    }
    const originBlock = triple(meta.originBlock, 'originBlock');
    const blocks = triple(meta.blocks, 'blocks');
    const treeDepth = treeDepthOf(blocks);
    const blockSize = 4 * meta.voxelSize;
    return {
        version: meta.version,
        flipXY: false,
        outside: meta.outside,
        voxelSize: meta.voxelSize,
        gridMin: [originBlock[0] * blockSize, originBlock[1] * blockSize, originBlock[2] * blockSize],
        blocks,
        treeDepth,
        nodes: decodeOctree(meta.root, meta, bin.subarray(masksBytes), treeDepth),
        leafData: u32s(bin, 0, meta.numMixedLeaves * 2),
        lighting: meta.lighting ?? null
    };
};

const decodeV1 = (meta: MetadataV1, bin: Uint8Array, flipXY: boolean): VoxelGrid => {
    const { nodeCount, leafDataCount, voxelResolution, gridBounds } = meta;
    if ((nodeCount + leafDataCount) * 4 !== bin.byteLength) {
        throw new Error(
            `The voxel binary is ${bin.byteLength} bytes where its metadata expects ${(nodeCount + leafDataCount) * 4}`
        );
    }
    const blockSize = 4 * voxelResolution;
    return {
        version: meta.version ?? '1.0',
        flipXY,
        outside: 'empty',
        voxelSize: voxelResolution,
        gridMin: [gridBounds.min[0], gridBounds.min[1], gridBounds.min[2]],
        blocks: [0, 1, 2].map((i) => Math.round((gridBounds.max[i] - gridBounds.min[i]) / blockSize)) as [
            number,
            number,
            number
        ],
        treeDepth: meta.treeDepth,
        nodes: u32s(bin, 0, nodeCount),
        leafData: u32s(bin, nodeCount * 4, leafDataCount),
        lighting: null
    };
};

/**
 * Decodes a voxel file's metadata and binary: version 2.x, 1.1, or the legacy 1.0 (flagged
 * `flipXY`). The arrays view `bin` where it is aligned rather than copying it.
 *
 * @param metadata - The parsed `.voxel.json`.
 * @param bin - The `.voxel.bin` bytes.
 * @returns The grid.
 */
const decodeVoxel = (metadata: unknown, bin: Uint8Array): VoxelGrid => {
    const meta = metadata as { version?: unknown };
    const [major, minor] = parseVersion(meta.version);
    if (major === 2) return decodeV2(meta as MetadataV2, bin);
    if (major === 1) return decodeV1(meta as MetadataV1, bin, minor < 1);
    throw new Error(`Unsupported voxel version ${String(meta.version)}`);
};

/**
 * Decodes a `.voxel.light.bin`: the lighting octree (leaf masks, topology), padding to 4 bytes,
 * RGBP colours, the distant map, then the block keys as LEB128 deltas.
 *
 * @param info - The metadata's `lighting`.
 * @param bytes - The `.voxel.light.bin` bytes.
 * @returns The lighting.
 */
const decodeVoxelLighting = (info: VoxelLightingInfo, bytes: Uint8Array): VoxelLighting => {
    if (info.color?.codec !== 'rgbp') {
        throw new Error(`Unknown voxel lighting colour codec ${JSON.stringify(info.color?.codec)}`);
    }
    if (info.distant && (info.distant.codec !== 'rgbp' || info.distant.mapping !== 'octahedral')) {
        throw new Error('Unknown voxel distant map encoding');
    }
    if (bytes.byteLength !== info.byteLength) {
        throw new Error(
            `The voxel lighting is ${bytes.byteLength} bytes where its metadata expects ${info.byteLength}`
        );
    }
    const blocks = triple(info.blocks, 'lighting.blocks');
    const treeDepth = treeDepthOf(blocks);
    const masksBytes = info.numMixedLeaves * 8;
    const treeBytes = masksBytes + info.numInteriorNodes * 2;
    const nodes = decodeOctree(info.root, info, bytes.subarray(masksBytes, treeBytes), treeDepth);

    const { count } = info.color;
    const colorOffset = (treeBytes + 3) & ~3;
    const size = info.distant ? info.distant.size : 0;
    const distantOffset = colorOffset + count * 4;
    let p = distantOffset + size * size * 4;
    if (p > bytes.length) throw new Error('The voxel lighting is too short for its counts');
    const keys = new Uint32Array(count);
    let prev = 0;
    for (let i = 0; i < count; i++) {
        let v = 0;
        let mul = 1;
        let b;
        do {
            if (p >= bytes.length) throw new Error('Truncated voxel lighting keys');
            b = bytes[p++];
            v += (b & 127) * mul;
            mul *= 128;
        } while (b & 128);
        if (i > 0 && v === 0) throw new Error('Voxel lighting keys are not strictly increasing');
        prev += v;
        if (prev > 0xffffffff) throw new Error('Voxel lighting key exceeds 32 bits');
        keys[i] = prev;
    }
    if (p !== bytes.length) throw new Error('Trailing bytes after the voxel lighting keys');
    return {
        originBlock: triple(info.originBlock, 'lighting.originBlock'),
        blocks,
        treeDepth,
        nodes,
        leafData: u32s(bytes, 0, info.numMixedLeaves * 2),
        keys,
        colors: bytes.subarray(colorOffset, colorOffset + count * 4),
        distant: info.distant ? { size, data: bytes.subarray(distantOffset, distantOffset + size * size * 4) } : null
    };
};

/**
 * The files in a zip archive (a `.voxel` bundle), by name, from its central directory. Stored
 * entries are views into `bytes`; deflated ones are inflated.
 *
 * @param bytes - The archive.
 * @returns Each entry's data.
 */
const readZip = async (bytes: Uint8Array): Promise<Map<string, Uint8Array>> => {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    // the end of central directory record: 22 bytes, then a comment of up to 64 KB
    let eocd = -1;
    for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 22 - 0xffff); i--) {
        if (view.getUint32(i, true) === 0x06054b50) {
            eocd = i;
            break;
        }
    }
    if (eocd < 0) throw new Error('Not a zip archive');
    const count = view.getUint16(eocd + 10, true);
    let p = view.getUint32(eocd + 16, true);
    const files = new Map<string, Uint8Array>();
    const decoder = new TextDecoder();
    for (let i = 0; i < count; i++) {
        if (view.getUint32(p, true) !== 0x02014b50) throw new Error('Invalid zip central directory');
        const method = view.getUint16(p + 10, true);
        const compressed = view.getUint32(p + 20, true);
        const nameLength = view.getUint16(p + 28, true);
        const extraLength = view.getUint16(p + 30, true);
        const commentLength = view.getUint16(p + 32, true);
        const local = view.getUint32(p + 42, true);
        const name = decoder.decode(bytes.subarray(p + 46, p + 46 + nameLength));
        p += 46 + nameLength + extraLength + commentLength;
        // the data follows the local header, whose name and extra field lengths may differ
        if (view.getUint32(local, true) !== 0x04034b50) throw new Error('Invalid zip local header');
        const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
        const data = bytes.subarray(start, start + compressed);
        if (method === 0) {
            files.set(name, data);
        } else if (method === 8) {
            const stream = new Blob([data as Uint8Array<ArrayBuffer>])
                .stream()
                .pipeThrough(new DecompressionStream('deflate-raw'));
            files.set(name, new Uint8Array(await new Response(stream).arrayBuffer()));
        } else {
            throw new Error(`Unsupported zip compression ${method} for ${name}`);
        }
    }
    return files;
};

const fetchBytes = async (url: string, what: string) => {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`Failed to fetch ${what}: ${response.status} ${response.statusText}`);
    return new Uint8Array(await response.arrayBuffer());
};

/**
 * Loads a voxel file: a `.voxel` bundle, or a `.voxel.json` whose `.voxel.bin` (found by its name)
 * is fetched at the same time. The lighting, when the file has it, is left to the grid's
 * `fetchLighting`: from the bundle, or the `.voxel.light.bin` beside the metadata.
 *
 * @param url - The bundle's or the metadata's url.
 * @returns The grid.
 */
const loadVoxel = async (url: string): Promise<VoxelGrid> => {
    if (new URL(url, location.href).pathname.toLowerCase().endsWith('.voxel')) {
        const files = await readZip(await fetchBytes(url, 'voxel bundle'));
        const entry = (suffix: string) => {
            for (const [name, data] of files) if (name.endsWith(suffix)) return data;
            throw new Error(`The voxel bundle has no ${suffix} file`);
        };
        const grid = decodeVoxel(JSON.parse(new TextDecoder().decode(entry('.voxel.json'))), entry('.voxel.bin'));
        const { lighting } = grid;
        if (lighting) grid.fetchLighting = async () => decodeVoxelLighting(lighting, entry('.voxel.light.bin'));
        return grid;
    }
    const [metadata, bin] = await Promise.all([
        fetch(url).then((response) => {
            if (!response.ok) throw new Error(`Failed to fetch voxel metadata: ${response.statusText}`);
            return response.json();
        }),
        fetchBytes(url.replace('.voxel.json', '.voxel.bin'), 'voxel binary')
    ]);
    const grid = decodeVoxel(metadata, bin);
    const { lighting } = grid;
    if (lighting) {
        grid.fetchLighting = async () =>
            decodeVoxelLighting(
                lighting,
                await fetchBytes(url.replace('.voxel.json', '.voxel.light.bin'), 'voxel lighting')
            );
    }
    return grid;
};

export { SOLID_NODE, decodeVoxel, decodeVoxelLighting, loadVoxel, readZip };
export type { VoxelGrid, VoxelLighting, VoxelLightingInfo, VoxelOutside };
