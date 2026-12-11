import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { deployGrebedoc, runDeployTasks } from '../scripts/deploy';
import type { BuildTarget } from '../scripts/targets';

describe('deployGrebedoc', () => {
    let tempDir: string;
    let mockServer: Server;
    let serverPort: number;
    let requestCount: number;
    const originalPassword = process.env.GIT_PAGES_PASSWORD;
    const originalRetries = process.env.GREBEDOC_RETRIES;
    const originalDelay = process.env.GREBEDOC_RETRY_DELAY;

    beforeEach(async () => {
        tempDir = await mkdtemp(join(tmpdir(), 'grebedoc-test-'));
        await writeFile(join(tempDir, 'index.html'), '<html>hello</html>');
        requestCount = 0;
    });

    afterEach(async () => {
        if (originalPassword !== undefined) {
            process.env.GIT_PAGES_PASSWORD = originalPassword;
        } else {
            delete process.env.GIT_PAGES_PASSWORD;
        }
        if (originalRetries !== undefined) {
            process.env.GREBEDOC_RETRIES = originalRetries;
        } else {
            delete process.env.GREBEDOC_RETRIES;
        }
        if (originalDelay !== undefined) {
            process.env.GREBEDOC_RETRY_DELAY = originalDelay;
        } else {
            delete process.env.GREBEDOC_RETRY_DELAY;
        }

        if (mockServer) {
            await new Promise<void>((resolve) => mockServer.close(() => resolve()));
        }
        await rm(tempDir, { recursive: true, force: true });
    });

    test('throws if GIT_PAGES_PASSWORD is missing', async () => {
        delete process.env.GIT_PAGES_PASSWORD;
        const target: BuildTarget = {
            name: 'grebedoc',
            siteUrl: 'https://x.amar.kim',
            analyticsDomain: 'x.amar.kim',
            outDir: tempDir
        };

        await expect(deployGrebedoc(target)).rejects.toThrow('GIT_PAGES_PASSWORD');
    });

    test('retries on 502 Bad Gateway and succeeds', async () => {
        process.env.GIT_PAGES_PASSWORD = 'test-password';

        mockServer = createServer((req, res) => {
            requestCount++;
            req.on('data', () => {});
            req.on('end', () => {
                if (requestCount === 1) {
                    res.statusCode = 502;
                    res.end('Bad Gateway');
                } else {
                    res.statusCode = 200;
                    res.end('OK');
                }
            });
        });

        await new Promise<void>((resolve) => {
            mockServer.listen(0, '127.0.0.1', () => {
                const address = mockServer.address();
                if (address instanceof Object && 'port' in address) {
                    serverPort = address.port;
                }
                resolve();
            });
        });

        const target: BuildTarget = {
            name: 'grebedoc',
            siteUrl: 'https://x.amar.kim',
            analyticsDomain: 'x.amar.kim',
            outDir: tempDir
        };

        const result = await deployGrebedoc(target, {
            apiUrl: `http://127.0.0.1:${serverPort}/`,
            retries: 2,
            retryDelay: 1,
            buffered: true
        });

        expect(requestCount).toBe(2);
        expect(result.output).not.toContain('% Total');
        expect(result.output).toContain('502');
        expect(result.output).toContain('[deploy] grebedoc deploy complete');
    });
});

describe('runDeployTasks', () => {
    const originalGithubActions = process.env.GITHUB_ACTIONS;
    const originalStepSummary = process.env.GITHUB_STEP_SUMMARY;
    let tempDir: string | undefined;

    afterEach(async () => {
        if (originalGithubActions !== undefined) {
            process.env.GITHUB_ACTIONS = originalGithubActions;
        } else {
            delete process.env.GITHUB_ACTIONS;
        }
        if (originalStepSummary !== undefined) {
            process.env.GITHUB_STEP_SUMMARY = originalStepSummary;
        } else {
            delete process.env.GITHUB_STEP_SUMMARY;
        }
        if (tempDir) {
            await rm(tempDir, { recursive: true, force: true });
            tempDir = undefined;
        }
    });

    test('flushes non-interleaved GitHub Actions groups and writes safe step summary', async () => {
        tempDir = await mkdtemp(join(tmpdir(), 'deploy-summary-'));
        const summaryPath = join(tempDir, 'summary.md');
        process.env.GITHUB_ACTIONS = 'true';
        process.env.GITHUB_STEP_SUMMARY = summaryPath;

        const stdoutLines: string[] = [];
        const stderrLines: string[] = [];
        const originalLog = console.log;
        const originalWarn = console.warn;
        const originalError = console.error;
        console.log = (...args: unknown[]) => stdoutLines.push(args.join(' '));
        console.warn = (...args: unknown[]) => stdoutLines.push(args.join(' '));
        console.error = (...args: unknown[]) => stderrLines.push(args.join(' '));

        try {
            const results = await runDeployTasks([
                {
                    name: 'cloudflare',
                    run: async () => {
                        await new Promise((resolve) => setTimeout(resolve, 20));
                        return {
                            status: 'ok',
                            output: 'cf line 1\ncf line 2',
                            detail: 'dist/cloudflare',
                            summaryDetail: 'dist/cloudflare'
                        };
                    }
                },
                {
                    name: 'netlify',
                    run: async () => ({
                        status: 'ok',
                        output: 'nl line 1\nnl line 2',
                        detail: 'dist/netlify',
                        summaryDetail: 'dist/netlify'
                    })
                },
                {
                    name: 'search-index',
                    run: async () => ({
                        status: 'warn',
                        output: '[search] index update error="secret-host.internal/health failed"',
                        detail: 'secret-host.internal/health failed',
                        summaryDetail: 'update failed (see logs)'
                    })
                }
            ]);

            expect(results.map((r) => r.status)).toEqual(['ok', 'ok', 'warn']);
        } finally {
            console.log = originalLog;
            console.warn = originalWarn;
            console.error = originalError;
        }

        expect(stderrLines).toEqual([]);

        const joinedStdout = stdoutLines.join('\n');
        // netlify finishes first, cloudflare finishes second; neither group interleaves
        expect(joinedStdout).toContain('::group::[deploy] netlify (ok,');
        expect(joinedStdout).toContain('nl line 1\nnl line 2\n::endgroup::');
        expect(joinedStdout).toContain('::group::[deploy] cloudflare (ok,');
        expect(joinedStdout).toContain('cf line 1\ncf line 2\n::endgroup::');
        expect(joinedStdout).toContain('::group::[deploy] search-index (warn,');
        expect(joinedStdout).toContain('[deploy] summary:');
        expect(joinedStdout).toContain('all deployments completed successfully (1 warning(s))');

        const summaryMarkdown = await readFile(summaryPath, 'utf8');
        expect(summaryMarkdown).toContain('### Deployment Summary');
        expect(summaryMarkdown).toContain('| cloudflare | ok |');
        expect(summaryMarkdown).toContain('| search-index | warn |');
        expect(summaryMarkdown).toContain('| update failed (see logs) |');
        expect(summaryMarkdown).not.toContain('secret-host.internal');
    });

    test('prints uncollapsed output and error annotation on failure without leaking raw error to summary', async () => {
        tempDir = await mkdtemp(join(tmpdir(), 'deploy-fail-'));
        const summaryPath = join(tempDir, 'summary.md');
        process.env.GITHUB_ACTIONS = 'true';
        process.env.GITHUB_STEP_SUMMARY = summaryPath;

        const stdoutLines: string[] = [];
        const stderrLines: string[] = [];
        const originalLog = console.log;
        const originalError = console.error;
        console.log = (...args: unknown[]) => stdoutLines.push(args.join(' '));
        console.error = (...args: unknown[]) => stderrLines.push(args.join(' '));

        try {
            await expect(
                runDeployTasks([
                    {
                        name: 'cloudflare',
                        run: async () => ({
                            status: 'ok',
                            output: 'cf ok',
                            detail: 'dist/cloudflare',
                            summaryDetail: 'dist/cloudflare'
                        })
                    },
                    {
                        name: 'grebedoc',
                        run: async () => {
                            throw new Error('curl failed against secret-url.internal');
                        }
                    }
                ])
            ).rejects.toThrow('1 deployment task(s) failed');
        } finally {
            console.log = originalLog;
            console.error = originalError;
        }

        const joinedStderr = stderrLines.join('\n');
        expect(joinedStderr).toContain('── [deploy] grebedoc (failed,');
        expect(joinedStderr).toContain('curl failed against secret-url.internal');
        expect(joinedStderr).toContain('── end [deploy] grebedoc (failed,');
        expect(joinedStderr).toContain(
            '::error title=Deploy failed: grebedoc::curl failed against secret-url.internal'
        );
        expect(joinedStderr).not.toContain('::group::[deploy] grebedoc');

        const summaryMarkdown = await readFile(summaryPath, 'utf8');
        expect(summaryMarkdown).toContain('| grebedoc | failed |');
        expect(summaryMarkdown).toContain('| failed (see logs) |');
        expect(summaryMarkdown).not.toContain('secret-url.internal');
    });
});
