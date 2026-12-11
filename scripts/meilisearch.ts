import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { Meilisearch } from 'meilisearch';

import type { SearchIndexEntry } from '../src/lib/types';
import { parseSearchIndex } from '../src/lib/validation';
import { config } from './config';
import { env } from './env';
import { type Logger, logger } from './log';

export interface MeilisearchUpdateResult {
    status: 'updated' | 'skipped' | 'failed';
    documents?: number;
    reason?: string;
    error?: string;
}

export interface MeilisearchUpdateOptions {
    log?: Pick<Logger, 'info' | 'warn' | 'error'>;
}

export async function updateMeilisearch(
    indexFilePath?: string,
    options?: MeilisearchUpdateOptions
): Promise<MeilisearchUpdateResult> {
    const log = options?.log ?? logger;
    const envConfig = {
        host: env.MEILISEARCH_HOST,
        apiKey: env.MEILISEARCH_MASTER_KEY
    };

    if (!envConfig.host || !envConfig.apiKey) {
        log.info('search', 'index update skipped reason="not_configured"');
        return { status: 'skipped', reason: 'not_configured' };
    }

    log.info('search', 'index update start');
    const STATIC_DIR = join(process.cwd(), 'static');
    const searchIndexFile =
        indexFilePath || env.SEARCH_INDEX_FILE || join(STATIC_DIR, 'indexes.json');

    try {
        const client = new Meilisearch({ host: envConfig.host, apiKey: envConfig.apiKey });
        await client.health();
        const index = client.index<SearchIndexEntry>('extensions');

        await index.updateSettings({
            searchableAttributes: ['name', 'pkg', 'lang', 'sourceName'],
            filterableAttributes: [
                'sourceName',
                'formattedSourceName',
                'category',
                'lang',
                'nsfw',
                'pkg'
            ],
            sortableAttributes: ['name', 'lang', 'version'],
            rankingRules: ['words', 'typo', 'proximity', 'attribute', 'sort', 'exactness'],
            pagination: { maxTotalHits: 10000 }
        });

        const allExtensions = parseSearchIndex(JSON.parse(await readFile(searchIndexFile, 'utf8')));

        if (!allExtensions.length) {
            log.warn('search', 'index update skipped reason="no_documents"');
            return { status: 'skipped', reason: 'no_documents' };
        }

        // Every indexed APK should point at our own releases. Anything else means
        // the index was built without a manifest (or the manifest lacks coverage).
        const releasePrefix = `https://github.com/${config.github.owner}/${config.github.repo}/releases/`;
        const upstream = allExtensions.filter((ext) => !ext.apkUrl?.startsWith(releasePrefix));
        if (upstream.length > 0) {
            log.warn(
                'search',
                `index update has upstream urls count=${upstream.length} sample=${JSON.stringify(upstream.slice(0, 3).map((ext) => ext.pkg))}`
            );
        }

        const existingDocs = await index.getDocuments<{ id: string }>({
            fields: ['id'],
            limit: 10000
        });

        const newDocuments = allExtensions.map((ext) => ({
            ...ext,
            id: `${ext.formattedSourceName.replace(/\./g, '_')}-${ext.pkg.replace(/\./g, '_')}`
        }));

        const newIds = new Set(newDocuments.map((doc) => doc.id));
        const existingIds = new Set(existingDocs.results.map((doc) => doc.id));
        const idsToDelete = Array.from(existingIds).filter((id) => !newIds.has(id));

        if (idsToDelete.length > 0) {
            log.info('search', `index delete removed_documents=${idsToDelete.length}`);
            await index.deleteDocuments(idsToDelete);
        }

        const task = await index.updateDocuments(newDocuments, { primaryKey: 'id' });
        const result = await client.tasks.waitForTask(task.taskUid, {
            timeout: 300000,
            interval: 1000
        });

        if (result.status === 'succeeded') {
            const stats = await index.getStats();
            log.info('search', `index update complete documents=${stats.numberOfDocuments}`);
            return { status: 'updated', documents: stats.numberOfDocuments };
        } else {
            const errorMessage = JSON.stringify(result.error);
            log.error('search', `index update failed error=${errorMessage}`);
            return { status: 'failed', error: errorMessage };
        }
    } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        log.error('search', `index update error=${JSON.stringify(errorMessage)}`);
        return { status: 'failed', error: errorMessage };
    }
}
