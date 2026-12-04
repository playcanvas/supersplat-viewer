import type { GsplatFormat } from '../settings';

/**
 * Maps an asset url from the document onto the url the viewer loads. A `data:` uri or an
 * absolute url is kept; a relative one resolves against the settings' base, or goes to the
 * host's `resolveFile`.
 */
type AssetResolver = (url: string) => Promise<string>;

/**
 * Maps a path, relative to the settings' base, onto a url the viewer can load. Lets a host back
 * the viewer with something that isn't a web server, such as a folder on disk. The url must keep
 * the path's folder layout (a service worker serving the folder, say), not a `blob:` url: the
 * engine resolves a streamed SOG's chunk files against its `lod-meta.json` url and picks each
 * file's parser by its extension.
 */
type ResolveFile = (path: string) => string | Promise<string>;

const isAbsolute = (url: string) => /^[a-z][a-z\d+.-]*:/i.test(url);

/**
 * @param base - The absolute url relative asset urls resolve against.
 * @param resolveFile - A host's resolver, which then takes every relative url instead.
 * @param baseUrl - The document's own `baseUrl`, when it is relative: joined in front of each
 * path handed to `resolveFile`.
 * @returns The resolver.
 */
const createAssetResolver = (base: string, resolveFile?: ResolveFile, baseUrl?: string): AssetResolver => {
    return (url: string) => {
        if (isAbsolute(url)) return Promise.resolve(url);
        if (resolveFile) {
            // the path relative to the document's base, normalised
            const root = 'http://root.invalid/';
            const dir = baseUrl && !isAbsolute(baseUrl) ? new URL(baseUrl.replace(/\/?$/, '/'), root).href : root;
            const path = new URL(url, dir).href;
            return Promise.resolve(resolveFile(path.startsWith(root) ? path.slice(root.length) : path));
        }
        return Promise.resolve(new URL(url, base).href);
    };
};

/**
 * The absolute url a document's relative urls resolve against: the `createViewer` `baseUrl`
 * option, else the document's `baseUrl` (itself relative to the settings url), else the
 * directory the settings were fetched from.
 *
 * @param settingsUrl - The url the settings were fetched from, or null when inline.
 * @param baseUrl - The document's `baseUrl`.
 * @param override - The `createViewer` `baseUrl` option.
 * @returns The base, or null when there is none to go on (inline settings with no base).
 */
const assetBase = (settingsUrl: string | null, baseUrl: string | undefined, override: string | undefined) => {
    if (override) return new URL(override, location.href).href;
    if (baseUrl) {
        if (isAbsolute(baseUrl)) return baseUrl;
        if (settingsUrl) return new URL(baseUrl, settingsUrl).href;
        return null;
    }
    return settingsUrl ? new URL('.', settingsUrl).href : null;
};

// The file name the engine's gsplat parsers expect for each format: they choose by extension
const FORMAT_NAMES: Partial<Record<GsplatFormat, string>> = {
    'streamed-sog': 'lod-meta.json',
    sog: 'scene.sog',
    ply: 'scene.ply',
    spz: 'scene.spz',
    lcc2: 'scene.lcc2',
    gsaf: 'scene.gsaf'
};

/**
 * The name to hand the engine for a splat asset: the url's own when it already says the format,
 * else one made up from the format. Null for a format the viewer doesn't load.
 *
 * @param url - The asset url.
 * @param format - The asset's format.
 * @returns The file name, or null.
 */
const gsplatFileName = (url: string, format: GsplatFormat): string | null => {
    const fallback = FORMAT_NAMES[format];
    if (!fallback) return null;
    const own = url.startsWith('data:') ? '' : (url.split(/[?#]/)[0].split('/').pop() ?? '');
    const lower = own.toLowerCase();
    const matches =
        format === 'streamed-sog'
            ? lower === 'lod-meta.json'
            : format === 'sog'
              ? lower.endsWith('.sog') || (lower.endsWith('.json') && lower !== 'lod-meta.json')
              : lower.endsWith(`.${format}`);
    return matches ? own : fallback;
};

export type { AssetResolver, ResolveFile };
export { assetBase, createAssetResolver, gsplatFileName };
