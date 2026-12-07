import type { ExperienceSettings, GsplatFormat } from '../settings';

/**
 * Maps asset urls from the document onto the urls the viewer loads. A `data:` uri or an absolute
 * url is kept; a relative one resolves against the settings' base. Inline settings with no base
 * can't have relative urls: `check` throws on a document with one, and `resolve` rejects one.
 */
type AssetResolver = {
    resolve: (url: string) => Promise<string>;
    check: (settings: ExperienceSettings) => void;
};

const isAbsolute = (url: string) => /^[a-z][a-z\d+.-]*:/i.test(url);

const noBase = (url: string, where?: string) =>
    new Error(
        `inline v3 settings have no base for '${url}'${where ? ` (${where})` : ''}: set baseUrl or use absolute urls`
    );

/**
 * @param base - The absolute url relative asset urls resolve against, or null when there is none
 * (inline settings with no base).
 * @returns The resolver.
 */
const createAssetResolver = (base: string | null): AssetResolver => ({
    resolve: (url) => {
        if (isAbsolute(url)) return Promise.resolve(url);
        if (base === null) return Promise.reject(noBase(url));
        return Promise.resolve(new URL(url, base).href);
    },
    check: (settings) => {
        if (base !== null) return;
        for (const [table, assets] of Object.entries(settings.assets)) {
            (assets as { url: string }[] | undefined)?.forEach((asset, i) => {
                if (!isAbsolute(asset.url)) throw noBase(asset.url, `assets.${table}[${i}]`);
            });
        }
    }
});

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

export type { AssetResolver };
export { assetBase, createAssetResolver, gsplatFileName };
