import { existsSync } from 'node:fs';
import {
    appendFile,
    copyFile,
    cp,
    mkdir,
    readFile,
    readdir,
    rm,
    writeFile
} from 'node:fs/promises';
import { join } from 'node:path';

import $ from 'dax';

import { formatSourceName, parseSourceUrl, type ParsedSource } from '../src/lib/search/utils';
export type { ParsedSource };
export { parseSourceUrl };
import type { SearchIndexEntry } from '../src/lib/types';
import type { JsonObject, JsonValue } from '../src/lib/validation';
import { parseAppData, parseExtension, parseSearchIndexEntry } from '../src/lib/validation';
import { config } from './config';
import { env, isCI } from './env';
import type { FlatAnimeStoreMeta } from './generate-index';
import { encodeAniyomiIndexPb, encodeIndexPb, flatAnimeToWrapper } from './generate-index';
import { logger } from './log';
import { isRecord, isString } from './releases/json';
import { MANIFEST_NAME, manifestAsset, parseReleaseManifest } from './releases/manifest';
import { flatUpstreamApkUrl } from './releases/sources';
import type { ReleaseManifest } from './releases/types';
import type { ExtensionConfig } from './types';
import { parseExtensionsData } from './validation';

const ROOT_DIR = process.cwd();
export const STATIC_DIR = join(ROOT_DIR, 'static');
const DATA_FILE = join(STATIC_DIR, 'data.json');
const SEARCH_INDEX_FILE = join(STATIC_DIR, 'indexes.json');
const TEMP_DIR = join(ROOT_DIR, 'tmp');
const EXTENSIONS_FILE = join(ROOT_DIR, 'extensions.json');

export type ExtensionsData = Record<string, Record<string, ExtensionConfig>>;

export interface ExtensionUpdate {
    category: string;
    key: string;
    ext: ExtensionConfig;
    hash: string;
}

export interface MaterializeFailure {
    category: string;
    key: string;
    name: string;
    reason: string;
}

export interface MaterializeResult {
    changed: boolean;
    failures: MaterializeFailure[];
}

interface GenerateDataOptions {
    commit?: string;
    dataFile?: string;
    searchIndexFile?: string;
    staticDir?: string;
    // Manifest overlay; absent without a publisher run.
    manifest?: ReleaseManifest;
    manifestFile?: string;
}

interface FindExtensionUpdatesOptions {
    quick: boolean;
    staticDir?: string;
    getRemoteHead?: (url: string) => Promise<string>;
    loadSyncedCommits?: () => Promise<Map<string, string>>;
}

function getMihonExtensions(index: JsonObject): JsonValue[] | undefined {
    const wrapper = index.extensionList;
    return isRecord(wrapper) && Array.isArray(wrapper.extensions) ? wrapper.extensions : undefined;
}

export function mirrorBaseUrl(): string {
    return (env.PUBLIC_SITE_URL || config.domains[0]).replace(/\/+$/, '');
}

// Rewrite to mirror URLs only for mirrored files.
async function rewriteMirroredIndexFiles(dest: string, key: string): Promise<boolean> {
    const url = `${mirrorBaseUrl()}/${key}`;
    let staleMirror = false;
    let indexChanged = false;

    const rewrite = (
        res: JsonObject | undefined,
        resUrl: string,
        subdir: string,
        fileName: string
    ): void => {
        if (!resUrl || !res) return;
        if (fileName && existsSync(join(dest, subdir, fileName))) {
            const mirroredUrl = `${url}/${subdir}/${fileName}`;
            if (res[resUrl] !== mirroredUrl) {
                res[resUrl] = mirroredUrl;
                indexChanged = true;
            }
        } else if (String(res[resUrl] ?? '').startsWith(`${url}/${subdir}/`)) {
            delete res[resUrl];
            indexChanged = true;
            staleMirror = true;
        }
    };

    try {
        const idx: JsonObject = JSON.parse(await readFile(join(dest, 'index.json'), 'utf8'));
        for (const ext of getMihonExtensions(idx) ?? []) {
            const res = isRecord(ext) && isRecord(ext.resources) ? ext.resources : undefined;
            if (!res) continue;
            rewrite(
                res,
                'apkUrl',
                'apk',
                String(res.apkUrl ?? '')
                    .split('/')
                    .pop() ?? ''
            );
            rewrite(
                res,
                'jarUrl',
                'jar',
                String(res.jarUrl ?? '')
                    .split('/')
                    .pop() ?? ''
            );
            if (isRecord(ext) && isString(ext.packageName)) {
                rewrite(res, 'iconUrl', 'icon', `${ext.packageName}.png`);
            }
        }
        if (indexChanged) await writeFile(join(dest, 'index.json'), JSON.stringify(idx));
    } catch (error) {
        logger.warn('extensions', `failed to rewrite mirrored index.json in ${dest}: ${error}`);
    }

    const repoFile = join(dest, 'repo.json');
    if (existsSync(repoFile)) {
        try {
            const repo: JsonObject = JSON.parse(await readFile(repoFile, 'utf8'));
            const mirroredIndex = `${url}/index.pb`;
            if (repo.index_v2 !== mirroredIndex) {
                repo.index_v2 = mirroredIndex;
                await writeFile(repoFile, JSON.stringify(repo, null, 2));
            }
        } catch (error) {
            logger.warn('extensions', `failed to rewrite mirrored repo.json in ${dest}: ${error}`);
        }
    }

    return staleMirror;
}

export async function setGithubOutput(key: string, value: string): Promise<void> {
    if (!env.GITHUB_OUTPUT) return;
    await appendFile(env.GITHUB_OUTPUT, `${key}=${value}\n`);
}

export async function loadExtensionsData(path = EXTENSIONS_FILE): Promise<ExtensionsData> {
    return parseExtensionsData(JSON.parse(await readFile(path, 'utf8')));
}

export async function saveExtensionsData(
    data: ExtensionsData,
    path = EXTENSIONS_FILE
): Promise<void> {
    await writeFile(path, `${JSON.stringify(data, null, 4)}\n`);
}

function toExtensionList(
    data: ExtensionsData
): Record<string, Array<Pick<ExtensionConfig, 'source' | 'name' | 'path' | 'commit'>>> {
    return Object.fromEntries(
        Object.entries(data).map(([category, extensions]) => [
            category,
            Object.values(extensions).map(({ source, name, path, commit }) => {
                const entry: Pick<ExtensionConfig, 'source' | 'name' | 'path' | 'commit'> = {
                    source,
                    name,
                    path
                };
                if (commit) entry.commit = commit;
                return entry;
            })
        ])
    );
}

function isMihonIndex(category: string): boolean {
    return category === 'mihon';
}

// Secozzi serves a Mihon-style wrapper under Aniyomi.
function isMihonEntry(raw: JsonValue): raw is JsonObject {
    return isRecord(raw) && (isString(raw.packageName) || isRecord(raw.resources));
}

async function loadRepoExtensions(
    category: string,
    repoPath: string,
    staticDir: string
): Promise<JsonValue[]> {
    const cleanPath = repoPath.replace(/^\//, '');
    const jsonPath = isMihonIndex(category)
        ? cleanPath.replace(/index\.(min\.json|pb)$/, 'index.json')
        : cleanPath.replace(/index\.pb$/, 'index.json');
    const repoFile = join(staticDir, jsonPath);
    if (!existsSync(repoFile)) return [];

    const raw: JsonValue = JSON.parse(await readFile(repoFile, 'utf8'));
    if (isMihonIndex(category)) {
        const list = isRecord(raw) ? getMihonExtensions(raw) : undefined;
        if (!list) {
            throw new Error(
                `Invalid extension index at ${repoPath}: expected extensionList.extensions`
            );
        }
        return list;
    }

    if (Array.isArray(raw)) return raw;
    if (isRecord(raw)) {
        const list = getMihonExtensions(raw);
        if (list) return list;
    }
    throw new Error(`Invalid extension index at ${repoPath}: expected array`);
}

function websiteFromSources(sources: JsonValue | undefined): string | undefined {
    if (!Array.isArray(sources) || !isRecord(sources[0])) return undefined;
    const url = sources[0].homeUrl ?? sources[0].baseUrl;
    return isString(url) && /^https?:\/\//.test(url) ? url : undefined;
}

function entryFromMihon(raw: JsonObject): JsonObject {
    const resources = isRecord(raw.resources) ? raw.resources : {};
    const sources = raw.sources;
    const source = Array.isArray(sources) && isRecord(sources[0]) ? sources[0] : undefined;
    const entry: JsonObject = {
        pkg: String(raw.packageName),
        name: String(raw.name),
        version: String(raw.versionName ?? ''),
        lang: isString(source?.language) ? source.language : '',
        apk:
            String(resources.apkUrl ?? '')
                .split('/')
                .pop() ?? '',
        nsfw:
            raw.contentWarning === 'CONTENT_WARNING_NSFW' ||
            raw.contentWarning === 'CONTENT_WARNING_MIXED'
                ? 1
                : 0
    };
    if (isString(resources.apkUrl)) entry.apkUrl = resources.apkUrl;
    if (isString(resources.jarUrl)) entry.jarUrl = resources.jarUrl;
    if (isString(resources.iconUrl)) entry.iconUrl = resources.iconUrl;
    if (raw.versionCode !== undefined) entry.code = Number(raw.versionCode);
    const website = websiteFromSources(sources);
    if (website) entry.website = website;
    return entry;
}

// Overlay release URLs when the manifest covers the package.
function applyManifestUrls(
    entry: SearchIndexEntry,
    manifest: ReleaseManifest | undefined,
    sourceKey: string
): void {
    if (!manifest) return;
    const apk = manifestAsset(manifest, sourceKey, entry.pkg, 'apk');
    if (apk) entry.apkUrl = apk.url;
    const jar = manifestAsset(manifest, sourceKey, entry.pkg, 'jar');
    if (jar) entry.jarUrl = jar.url;
}

export async function loadReleaseManifest(
    options: GenerateDataOptions
): Promise<ReleaseManifest | undefined> {
    if (options.manifest) return options.manifest;
    const file = options.manifestFile ?? env.RELEASE_MANIFEST_FILE;
    if (!file) return undefined;
    try {
        return parseReleaseManifest(JSON.parse(await readFile(file, 'utf8')));
    } catch {
        logger.warn(
            'data',
            `release manifest skip reason="unreadable" file=${JSON.stringify(file)}`
        );
        return undefined;
    }
}

// Latest release-assets.json snapshot; undefined when absent.
export async function fetchLatestReleaseManifest(
    fetcher: typeof fetch = fetch,
    retryDelays: number[] = [0, 5000, 15000]
): Promise<ReleaseManifest | undefined> {
    const { owner, repo } = config.github;
    const api = `https://api.github.com/repos/${owner}/${repo}`;
    const skip = (reason: string): undefined => {
        logger.warn('data', `release manifest fetch skip reason=${JSON.stringify(reason)}`);
        return undefined;
    };
    // Retry on rate limits; token moves to per-token quota.
    const headers = new Headers({ Accept: 'application/vnd.github+json' });
    const token = env.GITHUB_TOKEN;
    if (token) headers.set('Authorization', `Bearer ${token}`);
    const get = async (url: string): Promise<Response | undefined> => {
        for (const delay of retryDelays) {
            if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
            const response = await fetcher(url, { headers });
            if (response.ok) return response;
            if (response.status !== 403 && response.status !== 429 && response.status < 500) {
                return response;
            }
            logger.warn(
                'data',
                `release manifest fetch retry url=${url} status=${response.status}`
            );
        }
        return undefined;
    };
    const response = await get(`${api}/releases?per_page=30`);
    if (!response?.ok)
        return skip(response ? `list HTTP ${response.status}` : 'list retries exhausted');
    let releases: JsonValue;
    try {
        releases = JSON.parse(await response.text());
    } catch {
        return skip('invalid list JSON');
    }
    if (!Array.isArray(releases)) return skip('invalid list shape');
    const published = releases.filter(
        (value): value is JsonObject => isRecord(value) && value.draft !== true
    );
    published.sort((left, right) =>
        String(left.created_at ?? '').localeCompare(String(right.created_at ?? ''))
    );
    const latest = published[published.length - 1];
    if (!latest) return skip('no published releases');
    const assets = Array.isArray(latest.assets) ? latest.assets : [];
    const snapshot = assets.find(
        (asset): asset is JsonObject => isRecord(asset) && asset.name === MANIFEST_NAME
    );
    const downloadUrl =
        snapshot && isString(snapshot.browser_download_url)
            ? snapshot.browser_download_url
            : undefined;
    if (!downloadUrl) return skip('no manifest asset');
    const assetResponse = await get(downloadUrl);
    if (!assetResponse?.ok) {
        return skip(
            assetResponse ? `download HTTP ${assetResponse.status}` : 'download retries exhausted'
        );
    }
    try {
        return parseReleaseManifest(JSON.parse(await assetResponse.text()));
    } catch {
        return skip('invalid manifest JSON');
    }
}

async function generateSearchIndexJson(
    data: ExtensionsData,
    staticDir = STATIC_DIR,
    searchIndexFile = SEARCH_INDEX_FILE,
    manifest?: ReleaseManifest
): Promise<void> {
    logger.info('search', 'index generate start file="indexes.json"');

    const entries: SearchIndexEntry[] = [];
    let reposScanned = 0;

    for (const [category, repos] of Object.entries(data)) {
        for (const [key, repo] of Object.entries(repos)) {
            const rawIndex = await loadRepoExtensions(category, repo.path, staticDir);
            if (rawIndex.length === 0) {
                logger.warn(
                    'search',
                    `index source skip reason="missing_file" path=${JSON.stringify(repo.path)}`
                );
                continue;
            }

            reposScanned += 1;

            const repoUrl = repo.path.substring(0, repo.path.lastIndexOf('/'));
            const sourceName = repo.name;
            const formattedSourceName = formatSourceName(sourceName);

            for (const [index, rawExtension] of rawIndex.entries()) {
                const entryPath = `${repo.path}[${index}]`;
                let extension: SearchIndexEntry;
                try {
                    let parsed: JsonObject;
                    if (isMihonIndex(category) || isMihonEntry(rawExtension)) {
                        if (!isRecord(rawExtension)) {
                            throw new Error(`Invalid Mihon entry at ${entryPath}`);
                        }
                        parsed = entryFromMihon(rawExtension);
                    } else {
                        const flatEntry = parseExtension(rawExtension, entryPath);
                        parsed = { ...flatEntry };
                        // Flat indexes keep per-source baseUrl outside the parsed shape.
                        if (isRecord(rawExtension)) {
                            const website = websiteFromSources(rawExtension.sources);
                            if (website) parsed.website = website;
                        }
                    }
                    extension = parseSearchIndexEntry(
                        {
                            ...parsed,
                            repoUrl,
                            sourceName,
                            formattedSourceName,
                            category
                        },
                        entryPath
                    );
                } catch (error) {
                    logger.warn(
                        'search',
                        `index entry skip reason="invalid_entry" path=${JSON.stringify(entryPath)} error=${JSON.stringify(error instanceof Error ? error.message : String(error))}`
                    );
                    continue;
                }
                // Flat indexes carry no apkUrl; synthesize the pinned upstream URL.
                if (!extension.apkUrl && extension.apk && repo.commit) {
                    extension.apkUrl = flatUpstreamApkUrl(repo.source, repo.commit, extension.apk);
                }
                applyManifestUrls(extension, manifest, key);
                entries.push(extension);
            }
        }
    }

    await writeFile(searchIndexFile, JSON.stringify(entries));
    logger.info(
        'search',
        `index generate complete records=${entries.length} repos=${reposScanned} output=${JSON.stringify(searchIndexFile)}`
    );
}

export async function generateDataJson(
    data?: ExtensionsData,
    options: GenerateDataOptions = {}
): Promise<void> {
    logger.info('data', 'data generate start file="data.json"');

    const extensionsData = data ?? (await loadExtensionsData());
    const commit = options.commit ?? (await $`git rev-parse HEAD`.text()).trim();
    const dataFile = options.dataFile ?? DATA_FILE;
    const searchIndexFile = options.searchIndexFile ?? SEARCH_INDEX_FILE;
    const staticDir = options.staticDir ?? STATIC_DIR;
    const manifest = await loadReleaseManifest(options);
    const { owner, repo } = config.github;
    const source = `https://github.com/${owner}/${repo}`;

    await writeFile(
        dataFile,
        JSON.stringify({
            extensions: toExtensionList(extensionsData),
            domains: config.domains,
            source,
            commitLink: `${source}/commit/${commit}`,
            latestCommitHash: commit.substring(0, 7)
        })
    );

    await generateSearchIndexJson(extensionsData, staticDir, searchIndexFile, manifest);
    logger.info('data', `data generate complete commit=${commit.substring(0, 7)}`);
}

export async function getRemoteHead(source: string): Promise<string> {
    const { url, branch } = parseSourceUrl(source);
    const ref = branch ? `refs/heads/${branch}` : 'HEAD';
    const output = (await $`git ls-remote ${url} ${ref}`.text()).trim();
    return output.split(/\s+/)[0] ?? '';
}

async function loadSyncedCommits(dataFile = DATA_FILE): Promise<Map<string, string>> {
    const synced = new Map<string, string>();
    if (!existsSync(dataFile)) return synced;

    try {
        const data = parseAppData(JSON.parse(await readFile(dataFile, 'utf8')));
        Object.values(data.extensions)
            .flat()
            .forEach((entry) => {
                if (entry.path && entry.commit) synced.set(entry.path, entry.commit);
            });
    } catch (error) {
        logger.warn('extensions', `failed to parse synced commits from ${dataFile}: ${error}`);
    }

    return synced;
}

export async function findExtensionUpdates(
    data: ExtensionsData,
    options: FindExtensionUpdatesOptions
): Promise<ExtensionUpdate[]> {
    logger.info('extensions', 'update check start');

    const staticDir = options.staticDir ?? STATIC_DIR;
    const remoteHead = options.getRemoteHead ?? getRemoteHead;
    const synced = options.quick
        ? new Map<string, string>()
        : await (options.loadSyncedCommits ?? (() => loadSyncedCommits()))();

    const checks = Object.entries(data).flatMap(([category, group]) =>
        Object.entries(group).map(async ([key, ext]) => {
            try {
                const dest = join(staticDir, key);
                const syncedHash = synced.get(ext.path);

                if (!options.quick) {
                    if (existsSync(dest)) {
                        const staleMirror = await rewriteMirroredIndexFiles(dest, key);
                        if (staleMirror) {
                            logger.info(
                                'extensions',
                                `stale mirror detected key=${JSON.stringify(key)}`
                            );
                            await rm(dest, { recursive: true, force: true });
                            return { category, key, ext, hash: ext.commit || 'HEAD' };
                        }
                    } else {
                        return { category, key, ext, hash: ext.commit || 'HEAD' };
                    }

                    const sentinel =
                        isMihonIndex(category) || ext.path.endsWith('index.json')
                            ? 'index.json'
                            : (ext.path.split('/').pop() ?? 'index.min.json');
                    if (!existsSync(join(dest, sentinel))) {
                        return { category, key, ext, hash: ext.commit || 'HEAD' };
                    }
                }

                const remoteHash = await remoteHead(ext.source);

                if (options.quick && remoteHash !== ext.commit) {
                    logger.info(
                        'extensions',
                        `update available name=${JSON.stringify(ext.name)} from=${ext.commit?.slice(0, 7) ?? 'none'} to=${remoteHash.slice(0, 7)}`
                    );
                    return { category, key, ext, hash: remoteHash };
                }

                const compareHash = syncedHash ?? ext.commit;
                if (!options.quick && remoteHash !== compareHash) {
                    logger.info(
                        'extensions',
                        `update detected name=${JSON.stringify(ext.name)} from=${compareHash?.slice(0, 7) ?? 'none'} to=${remoteHash.slice(0, 7)}`
                    );
                    return { category, key, ext, hash: remoteHash };
                }
            } catch {
                logger.error('extensions', `update check failed name=${JSON.stringify(ext.name)}`);
            }

            return null;
        })
    );

    const updates = await Promise.all(checks);
    return updates.filter((update): update is ExtensionUpdate => update !== null);
}

export function applyCommitUpdates(data: ExtensionsData, updates: ExtensionUpdate[]): void {
    for (const { category, key, hash } of updates) {
        data[category][key].commit = hash;
    }
}

// Remove leftover APK/JAR dirs so binaries can't leak into dist.
export async function pruneBinaryDirs(
    data: ExtensionsData,
    staticDir = STATIC_DIR
): Promise<number> {
    let pruned = 0;
    for (const group of Object.values(data)) {
        for (const key of Object.keys(group)) {
            for (const subdir of ['apk', 'jar']) {
                const dir = join(staticDir, key, subdir);
                if (existsSync(dir)) {
                    await rm(dir, { recursive: true, force: true });
                    logger.info(
                        'extensions',
                        `prune binaries dir=${JSON.stringify(`${key}/${subdir}`)}`
                    );
                    pruned += 1;
                }
            }
        }
    }
    return pruned;
}

// Hosted output must not contain binaries.
export async function findBinaryArtifacts(dir: string): Promise<string[]> {
    const found: string[] = [];
    const scan = async (current: string): Promise<void> => {
        if (!existsSync(current)) return;
        const entries = await readdir(current, { withFileTypes: true });
        for (const entry of entries) {
            const full = join(current, entry.name);
            if (entry.isDirectory()) await scan(full);
            else if (full.endsWith('.apk') || full.endsWith('.jar')) found.push(full);
        }
    };
    await scan(dir);
    return found;
}

// Download missing wrapper icons; failures keep the upstream URL.
export const ICON_FETCH_CONCURRENCY = 8;
export const ICON_FETCH_TIMEOUT_MS = 30_000;
export const ICON_MAX_BYTES = 1024 * 1024;
export const ICON_FETCH_RETRIES = 2;
export const ICON_FETCH_RETRY_DELAY_MS = 500;

export interface IconFetchResult {
    fetched: number;
    cached: number;
    skipped: number;
    failed: number;
}

export interface IconFetchOptions {
    cacheDir?: string;
    retries?: number;
    retryBaseDelayMs?: number;
}

function isRetryableIconStatus(status: number): boolean {
    return status === 403 || status === 429 || status >= 500;
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchIconWithRetry(
    iconUrl: string,
    fetcher: typeof fetch,
    maxRetries: number,
    retryBaseDelayMs: number
): Promise<Uint8Array> {
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
        let response: Response;
        try {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), ICON_FETCH_TIMEOUT_MS);
            try {
                response = await fetcher(iconUrl, {
                    signal: controller.signal
                });
            } finally {
                clearTimeout(timer);
            }
        } catch (error) {
            if (attempt < maxRetries) {
                await sleep(retryBaseDelayMs * 2 ** attempt);
                continue;
            }
            throw error;
        }

        if (!response.ok) {
            if (attempt < maxRetries && isRetryableIconStatus(response.status)) {
                await sleep(retryBaseDelayMs * 2 ** attempt);
                continue;
            }
            throw new Error(`HTTP ${response.status}`);
        }

        if (!response.headers.get('content-type')?.startsWith('image/')) {
            throw new Error('non-image content-type');
        }

        let bytes: Uint8Array;
        try {
            bytes = new Uint8Array(await response.arrayBuffer());
        } catch (error) {
            if (attempt < maxRetries) {
                await sleep(retryBaseDelayMs * 2 ** attempt);
                continue;
            }
            throw error;
        }

        if (bytes.length === 0 || bytes.length > ICON_MAX_BYTES) {
            throw new Error(`unexpected size ${bytes.length}`);
        }

        return bytes;
    }

    throw new Error('icon fetch retries exhausted');
}

export async function fetchMissingIcons(
    data: ExtensionsData,
    staticDir = STATIC_DIR,
    fetcher: typeof fetch = fetch,
    onlyKeys?: string[],
    options?: IconFetchOptions
): Promise<IconFetchResult> {
    const cacheDir = options?.cacheDir ?? env.ICON_CACHE_DIR;
    const maxRetries = Math.max(0, options?.retries ?? ICON_FETCH_RETRIES);
    const retryBaseDelayMs = Math.max(0, options?.retryBaseDelayMs ?? ICON_FETCH_RETRY_DELAY_MS);
    const result: IconFetchResult = { fetched: 0, cached: 0, skipped: 0, failed: 0 };
    const scope = onlyKeys ? new Set(onlyKeys) : undefined;
    const createdDirs = new Set<string>();
    const tasks: Array<() => Promise<void>> = [];

    const ensureDir = async (dir: string): Promise<void> => {
        if (createdDirs.has(dir)) return;
        await mkdir(dir, { recursive: true });
        createdDirs.add(dir);
    };

    for (const [category, group] of Object.entries(data)) {
        for (const [key, repo] of Object.entries(group)) {
            if (scope && !scope.has(key)) continue;
            let entries: JsonValue[];
            try {
                entries = await loadRepoExtensions(category, repo.path, staticDir);
            } catch {
                continue;
            }
            for (const raw of entries) {
                if (!isMihonEntry(raw)) continue;
                const pkg = isString(raw.packageName) ? raw.packageName : '';
                const resources = isRecord(raw.resources) ? raw.resources : undefined;
                const iconUrl = resources && isString(resources.iconUrl) ? resources.iconUrl : '';
                if (!pkg || !iconUrl || !/^https?:\/\//.test(iconUrl)) continue;
                if (pkg.includes('/') || pkg.includes('\\') || pkg.includes('..')) continue;
                const destDir = join(staticDir, key, 'icon');
                const dest = join(destDir, `${pkg}.png`);
                if (existsSync(dest)) {
                    result.skipped += 1;
                    continue;
                }
                const repoCacheDir = cacheDir ? join(cacheDir, key) : undefined;
                const cachePath = repoCacheDir ? join(repoCacheDir, `${pkg}.png`) : undefined;
                if (cachePath && existsSync(cachePath)) {
                    await ensureDir(destDir);
                    await copyFile(cachePath, dest);
                    result.cached += 1;
                    continue;
                }
                tasks.push(async () => {
                    try {
                        const bytes = await fetchIconWithRetry(
                            iconUrl,
                            fetcher,
                            maxRetries,
                            retryBaseDelayMs
                        );
                        await ensureDir(destDir);
                        await writeFile(dest, bytes);
                        if (repoCacheDir && cachePath) {
                            await ensureDir(repoCacheDir);
                            await writeFile(cachePath, bytes);
                        }
                        result.fetched += 1;
                    } catch (error) {
                        result.failed += 1;
                        logger.warn(
                            'extensions',
                            `icon fetch skip pkg=${JSON.stringify(pkg)} error=${JSON.stringify(error instanceof Error ? error.message : String(error))}`
                        );
                    }
                });
            }
        }
    }

    for (let index = 0; index < tasks.length; index += ICON_FETCH_CONCURRENCY) {
        await Promise.all(tasks.slice(index, index + ICON_FETCH_CONCURRENCY).map((run) => run()));
    }

    logger.info(
        'extensions',
        `icons fetch complete fetched=${result.fetched} cached=${result.cached} skipped=${result.skipped} failed=${result.failed}`
    );
    return result;
}

const COMMIT_SHA_RE = /^[a-f0-9]{7,40}$/i;

export async function cloneRepository(
    source: string,
    temp: string,
    commit?: string
): Promise<'sparse' | 'full'> {
    const { url, branch } = parseSourceUrl(source);
    const pinned = commit && COMMIT_SHA_RE.test(commit) ? commit : undefined;

    if (pinned) {
        try {
            await mkdir(temp, { recursive: true });
            await $`git -C ${temp} init`.quiet();
            await $`git -C ${temp} remote add origin ${url}`.quiet();
            await $`git -C ${temp} sparse-checkout set --no-cone ${config.filesToCopy}`.quiet();
            await $`git -C ${temp} fetch --depth 1 --filter=blob:none origin ${pinned}`.quiet();
            await $`git -C ${temp} checkout --detach FETCH_HEAD`.quiet();
            return 'sparse';
        } catch {
            await rm(temp, { recursive: true, force: true });
            await mkdir(temp, { recursive: true });
            await $`git -C ${temp} init`.quiet();
            await $`git -C ${temp} remote add origin ${url}`.quiet();
            await $`git -C ${temp} fetch --depth 1 origin ${pinned}`.quiet();
            await $`git -C ${temp} checkout --detach FETCH_HEAD`.quiet();
            return 'full';
        }
    }

    const branchArgs = branch ? ['--branch', branch] : [];
    try {
        await $`git clone --depth 1 --filter=blob:none --sparse ${branchArgs} ${url} ${temp}`.quiet();
        await $`git -C ${temp} sparse-checkout set --no-cone ${config.filesToCopy}`.quiet();
        return 'sparse';
    } catch {
        await rm(temp, { recursive: true, force: true });
        await $`git clone --depth 1 ${branchArgs} ${url} ${temp}`.quiet();
        return 'full';
    }
}

export function shouldFailOnMaterializeErrors(): boolean {
    return isCI();
}

// Remove unconfigured sources; keep nesting prefixes.
export async function pruneRemovedRepos(
    data: ExtensionsData,
    staticDir = STATIC_DIR
): Promise<number> {
    if (!existsSync(staticDir)) return 0;

    const keys = Object.values(data).flatMap((group) => Object.keys(group));
    const isRepoDir = (relative: string) => keys.includes(relative);
    const isPrefix = (relative: string) => keys.some((key) => key.startsWith(`${relative}/`));
    let pruned = 0;

    const pruneEntry = async (current: string): Promise<void> => {
        const full = join(staticDir, current);
        const entries = await readdir(full, { withFileTypes: true });
        for (const entry of entries) {
            if (!entry.isDirectory()) continue;

            const relative = current ? `${current}/${entry.name}` : entry.name;
            if (isRepoDir(relative) || isPrefix(relative)) {
                if (isPrefix(relative)) await pruneEntry(relative);
                continue;
            }

            await rm(join(full, entry.name), { recursive: true, force: true });
            logger.info('extensions', `prune dir=${JSON.stringify(relative)}`);
            pruned += 1;
        }
    };

    await pruneEntry('');
    return pruned;
}

export interface MaterializeOptions {
    manifest?: ReleaseManifest;
}

// Convert a flat Aniyomi index to Aniyomi PB; stays JSON-only without repo.json.
export async function refreshFlatAnimeIndexPb(
    key: string,
    staticDir = STATIC_DIR,
    repo?: ExtensionConfig,
    manifest?: ReleaseManifest
): Promise<boolean> {
    const dir = join(staticDir, key);
    const repoFile = join(dir, 'repo.json');
    if (!existsSync(repoFile)) return false;
    let entries: JsonValue[] | undefined;
    for (const file of [join(dir, 'index.min.json'), join(dir, 'index.json')]) {
        if (!existsSync(file)) continue;
        try {
            const candidate: JsonValue = JSON.parse(await readFile(file, 'utf8'));
            if (Array.isArray(candidate)) {
                entries = candidate;
                break;
            }
        } catch (error) {
            logger.warn('extensions', `failed to parse candidate anime index ${file}: ${error}`);
        }
    }
    if (!entries) return false;

    let repoJson: JsonObject;
    try {
        repoJson = JSON.parse(await readFile(repoFile, 'utf8'));
    } catch (error) {
        logger.warn('extensions', `failed to parse repo.json in ${dir}: ${error}`);
        return false;
    }
    const meta = isRecord(repoJson.meta) ? repoJson.meta : undefined;
    if (!meta) return false;
    const name = isString(meta.name) ? meta.name : undefined;
    const signingKey = isString(meta.signingKeyFingerprint)
        ? meta.signingKeyFingerprint
        : undefined;
    const website = isString(meta.website) ? meta.website : undefined;
    if (!name || !signingKey || !website) return false;

    const storeMeta: FlatAnimeStoreMeta = {
        name,
        badgeLabel: isString(meta.shortName) ? meta.shortName : name,
        signingKey,
        website
    };
    const source = repo?.source;
    const commit = repo?.commit;
    const wrapper = flatAnimeToWrapper(
        entries,
        storeMeta,
        (_packageName, fileName) =>
            source && commit ? flatUpstreamApkUrl(source, commit, fileName) : '',
        `${mirrorBaseUrl()}/${key}`
    );
    await writeFile(
        join(dir, 'index.pb'),
        encodeAniyomiIndexPb(wrapper, { manifest, sourceKey: key })
    );
    const list = isRecord(wrapper.extensionList) ? wrapper.extensionList : undefined;
    const count = list && Array.isArray(list.extensions) ? list.extensions.length : 0;
    logger.info(
        'extensions',
        `flat anime index.pb regenerate key=${JSON.stringify(key)} entries=${count}`
    );
    return true;
}

// Overlay release URLs and regenerate index.pb.
export async function refreshMirrorIndexPb(
    category: string,
    key: string,
    staticDir = STATIC_DIR,
    manifest?: ReleaseManifest,
    repo?: ExtensionConfig
): Promise<boolean> {
    const indexFile = join(staticDir, key, 'index.json');
    if (!existsSync(indexFile)) {
        return isMihonIndex(category)
            ? false
            : refreshFlatAnimeIndexPb(key, staticDir, repo, manifest);
    }
    const wrapper: JsonObject = JSON.parse(await readFile(indexFile, 'utf8'));
    const list = isRecord(wrapper.extensionList) ? wrapper.extensionList : undefined;
    const rawExtensions = list && Array.isArray(list.extensions) ? list.extensions : [];
    const wrapped = list !== undefined && Array.isArray(list.extensions);
    if (!isMihonIndex(category) && !wrapped) {
        return refreshFlatAnimeIndexPb(key, staticDir, repo, manifest);
    }
    let overlaid = 0;
    for (const raw of rawExtensions) {
        if (!isRecord(raw)) continue;
        const resources = isRecord(raw.resources) ? raw.resources : undefined;
        const packageName = isString(raw.packageName) ? raw.packageName : '';
        if (!resources || !packageName || !manifest) continue;
        const asset = manifestAsset(manifest, key, packageName, 'apk');
        if (asset && resources.apkUrl !== asset.url) {
            resources.apkUrl = asset.url;
            overlaid += 1;
        }
        if (isMihonIndex(category)) {
            const jarAsset = manifestAsset(manifest, key, packageName, 'jar');
            if (jarAsset && resources.jarUrl !== jarAsset.url) {
                resources.jarUrl = jarAsset.url;
                overlaid += 1;
            }
        }
    }
    if (overlaid > 0) await writeFile(indexFile, JSON.stringify(wrapper));
    const indexPb = isMihonIndex(category) ? encodeIndexPb(wrapper) : encodeAniyomiIndexPb(wrapper);
    await writeFile(join(staticDir, key, 'index.pb'), indexPb);
    logger.info(
        'extensions',
        `mirror index.pb regenerate key=${JSON.stringify(key)} overlaid=${overlaid}`
    );
    return true;
}

// Point mirrored catalogs at release URLs; no-op without a manifest.
export async function overlayReleaseManifest(
    data: ExtensionsData,
    staticDir = STATIC_DIR,
    options: GenerateDataOptions = {}
): Promise<number> {
    const manifest = options.manifest ?? (await loadReleaseManifest(options));
    if (!manifest) {
        logger.info('extensions', 'manifest overlay skipped (no release manifest)');
        return 0;
    }
    let regenerated = 0;
    for (const [category, entries] of Object.entries(data)) {
        for (const [key, repo] of Object.entries(entries)) {
            if (await refreshMirrorIndexPb(category, key, staticDir, manifest, repo)) {
                regenerated += 1;
            }
        }
    }
    logger.info('extensions', `manifest overlay complete keys=${regenerated}`);
    return regenerated;
}

// Legacy /apk/ redirects for flat clients. Fail-closed: missing URLs throw.
export async function generateRedirects(
    data: ExtensionsData,
    staticDir = STATIC_DIR,
    options: GenerateDataOptions = {}
): Promise<number> {
    const manifest = options.manifest ?? (await loadReleaseManifest(options));
    const outFile = join(staticDir, '_redirects');
    if (!manifest) {
        if (existsSync(outFile)) await rm(outFile, { force: true });
        logger.info('extensions', 'redirects skipped (no release manifest)');
        return 0;
    }
    const rules: string[] = [];
    for (const [key, repo] of Object.entries(data.aniyomi ?? {})) {
        // Only yuzono/anime ever served legacy /apk/ URLs; other index.pb
        // repos (e.g. secozzi) ship an unpublished deprecation stub.
        if (!repo.path.endsWith('index.min.json') && key !== 'yuzono/anime') continue;
        const flatFile = join(staticDir, key, 'index.min.json');
        if (!existsSync(flatFile)) continue;
        let parsed: JsonValue;
        try {
            parsed = JSON.parse(await readFile(flatFile, 'utf8'));
        } catch {
            continue;
        }
        if (!Array.isArray(parsed)) continue;
        for (const entry of parsed) {
            if (!isRecord(entry)) continue;
            const packageName = isString(entry.pkg) ? entry.pkg : undefined;
            const fileName = isString(entry.apk) ? entry.apk : undefined;
            if (!packageName || !fileName) continue;
            const asset = manifestAsset(manifest, key, packageName, 'apk');
            if (!asset) {
                throw new Error(`redirects fail-closed: no release URL for ${key}/${packageName}`);
            }
            rules.push(`/${key}/apk/${fileName} ${asset.url} 302`);
        }
    }
    await writeFile(outFile, `${rules.join('\n')}\n`);
    logger.info('extensions', `redirects generate complete rules=${rules.length}`);
    return rules.length;
}

export async function materializeExtensions(
    data: ExtensionsData,
    updates: ExtensionUpdate[],
    options: MaterializeOptions = {}
): Promise<MaterializeResult> {
    if (updates.length === 0) return { changed: false, failures: [] };

    logger.info('extensions', `materialize start count=${updates.length}`);
    await $`rm -rf ${TEMP_DIR}`;

    let changed = false;
    const failures: MaterializeFailure[] = [];
    let sparseClones = 0;
    let fullClones = 0;

    try {
        for (const { key, ext, hash, category } of updates) {
            logger.info('extensions', `materialize item start name=${JSON.stringify(ext.name)}`);
            const temp = join(TEMP_DIR, key);
            const dest = join(STATIC_DIR, key);

            try {
                await mkdir(join(temp, '..'), { recursive: true });
                const cloneMode = await cloneRepository(ext.source, temp, hash);
                if (cloneMode === 'sparse') sparseClones += 1;
                else fullClones += 1;

                await $`rm -rf ${dest} && mkdir -p ${dest}`;

                for (const file of config.filesToCopy) {
                    const srcPath = join(temp, file);
                    if (existsSync(srcPath)) {
                        await cp(srcPath, join(dest, file), {
                            recursive: true
                        });
                    }
                }

                // Fetch wrapper icons missing from the branch before the
                // mirror rewrite, so freshly copied indexes can point at
                // local icon files immediately.
                await fetchMissingIcons(data, STATIC_DIR, fetch, [key]);
                await rewriteMirroredIndexFiles(dest, key);
                await refreshMirrorIndexPb(category, key, STATIC_DIR, options.manifest, {
                    ...ext,
                    commit: hash
                });

                data[category][key].commit = hash;
                changed = true;
                logger.info(
                    'extensions',
                    `materialize item complete name=${JSON.stringify(ext.name)}`
                );
            } catch (error) {
                const reason = error instanceof Error ? error.message : String(error);
                failures.push({ category, key, name: ext.name, reason });
                logger.error(
                    'extensions',
                    `materialize item failed name=${JSON.stringify(ext.name)}`,
                    error
                );
            } finally {
                await rm(temp, { recursive: true, force: true });
            }
        }
    } finally {
        await $`rm -rf ${TEMP_DIR}`;
    }

    logger.info(
        'extensions',
        `materialize complete updates=${updates.length} changed=${changed} failures=${failures.length} sparse_clones=${sparseClones} full_clones=${fullClones}`
    );

    return { changed, failures };
}
