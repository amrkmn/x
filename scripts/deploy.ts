import { appendFile } from 'node:fs/promises';
import { constants, zstdCompressSync } from 'node:zlib';

import $, { type CommandBuilder } from 'dax';

import { env } from './env';
import { logger, sanitizeCommandOutput, writeLogSection } from './log';
import { updateMeilisearch } from './meilisearch';
import { BUILD_TARGETS, type BuildTarget } from './targets';

export class DeployCommandError extends Error {
    constructor(
        message: string,
        readonly exitCode: number,
        readonly output: string
    ) {
        super(message);
        this.name = 'DeployCommandError';
    }
}

export interface DeployOptions {
    buffered?: boolean;
}

export interface DeployStepResult {
    output: string;
    detail: string;
    summaryDetail: string;
}

export type DeployTaskStatus = 'ok' | 'warn' | 'skipped' | 'failed';

export interface DeployTaskRunResult {
    status?: DeployTaskStatus;
    output: string;
    detail?: string;
    summaryDetail?: string;
    error?: string;
}

export interface DeployTask {
    name: string;
    run: () => Promise<DeployTaskRunResult>;
}

export interface DeployTaskResult {
    name: string;
    status: DeployTaskStatus;
    durationMs: number;
    output: string;
    detail?: string;
    summaryDetail?: string;
    error?: string;
}

async function runCapturedCommand(command: CommandBuilder): Promise<string> {
    const result = await command.captureCombined().noThrow();
    const cleaned = sanitizeCommandOutput(result.combined);
    if (result.code !== 0) {
        throw new DeployCommandError(`Exited with code: ${result.code}`, result.code, cleaned);
    }
    return cleaned;
}

function joinOutputLines(lines: Array<string | undefined>): string {
    return lines.filter((line): line is string => Boolean(line && line.length > 0)).join('\n');
}

async function runDeployStep(options: {
    name: string;
    startMessage: string;
    completeMessage: string;
    detail: string;
    summaryDetail: string;
    buffered?: boolean;
    execute: () => Promise<string>;
}): Promise<DeployStepResult> {
    const startLine = `[deploy] ${options.startMessage}`;

    try {
        const commandOutput = await options.execute();
        const completeLine = `[deploy] ${options.completeMessage}`;
        const output = joinOutputLines([startLine, commandOutput, completeLine]);

        if (!options.buffered) {
            writeLogSection({
                title: `[deploy] ${options.name}`,
                body: output,
                collapsed: true
            });
        }

        return {
            output,
            detail: options.detail,
            summaryDetail: options.summaryDetail
        };
    } catch (error) {
        if (error instanceof DeployCommandError) {
            const fullOutput = joinOutputLines([startLine, error.output]);
            if (!options.buffered) {
                writeLogSection({
                    title: `[deploy] ${options.name} (failed)`,
                    body: fullOutput,
                    collapsed: false,
                    isError: true,
                    errorTitle: `Deploy failed: ${options.name}`,
                    errorMessage: error.message
                });
            }
            throw new DeployCommandError(error.message, error.exitCode, fullOutput);
        }

        if (!options.buffered) {
            const message = error instanceof Error ? error.message : String(error);
            writeLogSection({
                title: `[deploy] ${options.name} (failed)`,
                body: joinOutputLines([startLine, message]),
                collapsed: false,
                isError: true,
                errorTitle: `Deploy failed: ${options.name}`,
                errorMessage: message
            });
        }
        throw error;
    }
}

export async function deployCloudflare(
    target: BuildTarget,
    message: string,
    options: DeployOptions = {}
): Promise<DeployStepResult> {
    return runDeployStep({
        name: 'cloudflare',
        startMessage: `cloudflare deploy start outDir=${target.outDir}`,
        completeMessage: 'cloudflare deploy complete',
        detail: target.outDir,
        summaryDetail: target.outDir,
        buffered: options.buffered,
        execute: () =>
            runCapturedCommand(
                $`nubx wrangler deploy --assets ${target.outDir} --message ${message}`
            )
    });
}

export async function deployNetlify(
    target: BuildTarget,
    message: string,
    options: DeployOptions = {}
): Promise<DeployStepResult> {
    return runDeployStep({
        name: 'netlify',
        startMessage: `netlify deploy start outDir=${target.outDir}`,
        completeMessage: 'netlify deploy complete',
        detail: target.outDir,
        summaryDetail: target.outDir,
        buffered: options.buffered,
        execute: () =>
            runCapturedCommand(
                $`nubx netlify deploy --prod --dir ${target.outDir} --message ${message}`
            )
    });
}

export interface DeployGrebedocOptions extends DeployOptions {
    retries?: number;
    retryDelay?: number;
    apiUrl?: string;
}

export async function deployGrebedoc(
    target: BuildTarget,
    options: DeployGrebedocOptions = {}
): Promise<DeployStepResult> {
    const password = process.env.GIT_PAGES_PASSWORD;
    if (!password) {
        throw new Error('GIT_PAGES_PASSWORD environment variable is not set');
    }

    const retries =
        options.retries ??
        (process.env.GREBEDOC_RETRIES ? Number.parseInt(process.env.GREBEDOC_RETRIES, 10) : 3);
    const retryDelay =
        options.retryDelay ??
        (process.env.GREBEDOC_RETRY_DELAY
            ? Number.parseInt(process.env.GREBEDOC_RETRY_DELAY, 10)
            : 5);

    const safeRetries = Number.isFinite(retries) && retries >= 0 ? retries : 3;
    const safeDelay = Number.isFinite(retryDelay) && retryDelay >= 0 ? retryDelay : 5;

    // 1. Create tar archive bytes via dax
    const tarBytes = await $`tar -cf - -C ${target.outDir} .`.bytes();

    // 2. Compress using Node's native zstd
    const compressed = zstdCompressSync(tarBytes, {
        params: { [constants.ZSTD_c_compressionLevel]: 3 }
    });
    const sizeMiB = (compressed.byteLength / (1024 * 1024)).toFixed(2);

    // 3. Upload directly via curl (curl preserves custom Host header).
    // Restrict TLS key exchange to classical curves so ClientHello fits in a
    // single TCP packet (avoids PMTU/fragmentation hangs with X25519MLKEM768
    // on Anycast routes) and cap connect/TLS handshake stalls at 15s.
    const host = new URL(target.siteUrl).host;
    const apiUrl = options.apiUrl || process.env.GREBEDOC_API_URL || 'https://grebedoc.dev/';

    return runDeployStep({
        name: 'grebedoc',
        startMessage: `grebedoc deploy start outDir=${target.outDir} size=${sizeMiB}MiB retries=${safeRetries} retryDelay=${safeDelay}s`,
        completeMessage: 'grebedoc deploy complete',
        detail: `${target.outDir} (${sizeMiB}MiB)`,
        summaryDetail: `${target.outDir} (${sizeMiB} MiB)`,
        buffered: options.buffered,
        execute: () =>
            runCapturedCommand(
                $`curl -fsSL ${apiUrl} -X PUT -H ${`Host: ${host}`} -H ${`Authorization: Pages ${password}`} -H "Content-Type: application/x-tar+zstd" --curves X25519:P-256:P-384 --connect-timeout 15 --retry ${safeRetries} --retry-delay ${safeDelay} --retry-all-errors --data-binary @-`.stdin(
                    compressed
                )
            )
    });
}

export function formatDeploySummary(results: DeployTaskResult[]): string {
    const maxNameWidth = results.reduce((max, r) => Math.max(max, r.name.length + 1), 0);
    const lines = ['[deploy] summary:'];

    for (const result of results) {
        const label = `${result.name}:`.padEnd(maxNameWidth);
        const status = result.status.padEnd(7);
        const duration = `(${(result.durationMs / 1000).toFixed(2)}s)`;
        const detail = result.detail ? ` ${result.detail}` : '';
        lines.push(`  - ${label} ${status} ${duration}${detail}`);
    }

    return lines.join('\n');
}

function escapeMarkdownCell(value: string): string {
    return value.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

export function formatStepSummaryMarkdown(results: DeployTaskResult[]): string {
    const lines = [
        '### Deployment Summary',
        '',
        '| Target | Status | Duration | Details |',
        '| --- | --- | --- | --- |'
    ];

    for (const result of results) {
        const duration = `${(result.durationMs / 1000).toFixed(2)}s`;
        const safeDetail =
            result.summaryDetail ??
            (result.status === 'ok' || result.status === 'skipped'
                ? (result.detail ?? '-')
                : 'see logs');
        lines.push(
            `| ${escapeMarkdownCell(result.name)} | ${result.status} | ${duration} | ${escapeMarkdownCell(safeDetail)} |`
        );
    }

    return `${lines.join('\n')}\n`;
}

export async function runDeployTasks(tasks: DeployTask[]): Promise<DeployTaskResult[]> {
    logger.info(
        'deploy',
        `starting concurrent deployment of ${tasks.length} targets (${tasks.map((task) => task.name).join(', ')})`
    );

    const results = await Promise.all(
        tasks.map(async (task): Promise<DeployTaskResult> => {
            const startedAt = Date.now();
            try {
                const outcome = await task.run();
                const durationMs = Date.now() - startedAt;
                const status: DeployTaskStatus = outcome.status ?? 'ok';
                const taskResult: DeployTaskResult = {
                    name: task.name,
                    status,
                    durationMs,
                    output: outcome.output,
                    detail: outcome.detail,
                    summaryDetail: outcome.summaryDetail,
                    error: outcome.error
                };

                writeLogSection({
                    title: `[deploy] ${task.name} (${status}, ${(durationMs / 1000).toFixed(2)}s)`,
                    body: outcome.output,
                    collapsed: status !== 'failed',
                    isError: status === 'failed',
                    errorTitle: `Deploy failed: ${task.name}`,
                    errorMessage: outcome.error
                });

                return taskResult;
            } catch (error) {
                const durationMs = Date.now() - startedAt;
                const errorMessage = error instanceof Error ? error.message : String(error);
                const body =
                    error instanceof DeployCommandError
                        ? error.output || errorMessage
                        : errorMessage;
                const summaryDetail =
                    error instanceof DeployCommandError
                        ? `exit code ${error.exitCode}`
                        : 'failed (see logs)';

                const taskResult: DeployTaskResult = {
                    name: task.name,
                    status: 'failed',
                    durationMs,
                    output: body,
                    detail: errorMessage,
                    summaryDetail,
                    error: errorMessage
                };

                writeLogSection({
                    title: `[deploy] ${task.name} (failed, ${(durationMs / 1000).toFixed(2)}s)`,
                    body,
                    collapsed: false,
                    isError: true,
                    errorTitle: `Deploy failed: ${task.name}`,
                    errorMessage
                });

                return taskResult;
            }
        })
    );

    console.log(formatDeploySummary(results));

    const summaryPath = env.GITHUB_STEP_SUMMARY;
    if (summaryPath) {
        await appendFile(summaryPath, formatStepSummaryMarkdown(results), 'utf8');
    }

    const failures = results.filter((result) => result.status === 'failed');
    if (failures.length > 0) {
        logger.error(
            'deploy',
            `${failures.length} deployment task(s) failed: ${failures.map((f) => f.name).join(', ')}`
        );
        throw new Error(`${failures.length} deployment task(s) failed`);
    }

    const warnings = results.filter((result) => result.status === 'warn');
    if (warnings.length > 0) {
        logger.warn(
            'deploy',
            `all deployments completed successfully (${warnings.length} warning(s))`
        );
    } else {
        logger.info('deploy', 'all deployments completed successfully');
    }

    return results;
}

export interface DeployAllOptions {
    message?: string;
    grebedocRetries?: number;
    grebedocRetryDelay?: number;
}

export async function deployAll(options: DeployAllOptions = {}): Promise<void> {
    const message = options.message || process.env.DEPLOY_MESSAGE || 'deploy';

    const cloudflareTarget = BUILD_TARGETS.find((t) => t.name === 'cloudflare');
    const netlifyTarget = BUILD_TARGETS.find((t) => t.name === 'netlify');
    const grebedocTarget = BUILD_TARGETS.find((t) => t.name === 'grebedoc');

    if (!cloudflareTarget || !netlifyTarget || !grebedocTarget) {
        throw new Error('Missing build target configuration for deployment');
    }

    const tasks: DeployTask[] = [
        {
            name: 'cloudflare',
            run: () => deployCloudflare(cloudflareTarget, message, { buffered: true })
        },
        {
            name: 'netlify',
            run: () => deployNetlify(netlifyTarget, message, { buffered: true })
        },
        {
            name: 'grebedoc',
            run: () =>
                deployGrebedoc(grebedocTarget, {
                    retries: options.grebedocRetries,
                    retryDelay: options.grebedocRetryDelay,
                    buffered: true
                })
        },
        {
            name: 'search-index',
            run: async () => {
                const lines: string[] = [];
                const captureLog = {
                    info: (scope: string, msg: string) => lines.push(`[${scope}] ${msg}`),
                    warn: (scope: string, msg: string) => lines.push(`[${scope}] WARN: ${msg}`),
                    error: (scope: string, msg: string) => lines.push(`[${scope}] ERROR: ${msg}`)
                };
                const result = await updateMeilisearch(`${cloudflareTarget.outDir}/indexes.json`, {
                    log: captureLog
                });
                const output = lines.join('\n');
                if (result.status === 'updated') {
                    const detail = `documents=${result.documents ?? 0}`;
                    return {
                        status: 'ok',
                        output,
                        detail,
                        summaryDetail: detail
                    };
                }
                if (result.status === 'skipped') {
                    const detail = result.reason ?? 'skipped';
                    return {
                        status: 'skipped',
                        output,
                        detail,
                        summaryDetail: detail
                    };
                }
                return {
                    status: 'warn',
                    output,
                    detail: result.error ?? 'update failed',
                    summaryDetail: 'update failed (see logs)'
                };
            }
        }
    ];

    await runDeployTasks(tasks);
}
