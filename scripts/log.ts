import { env, isCI } from './env';

type LogLevel = 'info' | 'warn' | 'error';

const SCOPE_COLORS = new Map<string, string>([
    ['extensions', '\x1b[35m'],
    ['task', '\x1b[34m'],
    ['search', '\x1b[32m'],
    ['data', '\x1b[33m'],
    ['deploy', '\x1b[36m']
]);

export function isGitHubActions(): boolean {
    return env.GITHUB_ACTIONS === 'true';
}

const ESC = String.fromCharCode(0x1b);
const NON_SGR_CSI_RE = new RegExp(`${ESC}\\[[0-9;?]*[A-Za-ln-z~]`, 'g');
const SGR_RE = new RegExp(`${ESC}\\[[0-9;]*m`, 'g');

/**
 * Normalizes raw CLI output by collapsing carriage-return progress updates,
 * removing zero-width spaces and cursor/erase escape codes (while keeping SGR colors),
 * and collapsing redundant blank lines.
 */
export function sanitizeCommandOutput(raw: string): string {
    const normalized = raw
        .replace(/\r\n/g, '\n')
        .replace(/\u200b/g, '')
        .replace(NON_SGR_CSI_RE, '');
    const lines = normalized.split('\n').map((line) => {
        if (!line.includes('\r')) return line;
        const segments = line.split('\r');
        for (let i = segments.length - 1; i >= 0; i--) {
            if (segments[i].length > 0) {
                return segments[i];
            }
        }
        return '';
    });

    const collapsed: string[] = [];
    let previousWasBlank = false;

    for (const line of lines) {
        const isBlank = line.replace(SGR_RE, '').trim().length === 0;
        if (isBlank) {
            if (collapsed.length > 0 && !previousWasBlank) {
                collapsed.push('');
                previousWasBlank = true;
            }
            continue;
        }
        collapsed.push(line);
        previousWasBlank = false;
    }

    while (collapsed.length > 0 && collapsed[collapsed.length - 1] === '') {
        collapsed.pop();
    }

    return collapsed.join('\n');
}

export interface LogSectionOptions {
    title: string;
    body: string;
    collapsed?: boolean;
    isError?: boolean;
    errorTitle?: string;
    errorMessage?: string;
}

function escapeAnnotation(value: string): string {
    return value.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
}

/**
 * Emits a self-contained log section, using collapsible GitHub Actions groups
 * for successful/warning sections and expanded output + annotations for failures.
 */
export function writeLogSection(options: LogSectionOptions): void {
    const { title, body, collapsed = true, isError = false, errorTitle, errorMessage } = options;

    if (isGitHubActions()) {
        if (collapsed) {
            console.log(`::group::${title}`);
            if (body) {
                console.log(body);
            }
            console.log('::endgroup::');
        } else {
            console.error(`── ${title} ──`);
            if (body) {
                console.error(body);
            }
            console.error(`── end ${title} ──`);
        }

        if (isError && errorMessage) {
            console.error(
                `::error title=${escapeAnnotation(errorTitle ?? title)}::${escapeAnnotation(errorMessage)}`
            );
        }
        return;
    }

    const logFn = isError ? console.error : console.log;
    logFn(`── ${title} ──`);
    if (body) {
        logFn(body);
    }
}

function supportsColor(): boolean {
    return Boolean(process.stdout.isTTY && env.NO_COLOR === undefined);
}

const CI_ENV_VARS = [
    'GITHUB_ACTIONS',
    'GITLAB_CI',
    'CIRCLECI',
    'TRAVIS',
    'JENKINS_HOME',
    'BUILDKITE',
    'DRONE',
    'RENDER',
    'CF_PAGES',
    'VERCEL'
];

function isInteractiveTerminal(): boolean {
    if (!process.stdout.isTTY || env.TERM === 'dumb' || isCI()) return false;
    return !CI_ENV_VARS.some((envVar) => process.env[envVar]);
}

export function formatTransferStats(
    bytes: number,
    elapsedSeconds: number,
    totalBytes?: number
): string {
    const sizeMB = (bytes / (1024 * 1024)).toFixed(2);
    const speedMBps =
        elapsedSeconds > 0 ? (bytes / (1024 * 1024) / elapsedSeconds).toFixed(2) : '0.00';
    const hasTotal = totalBytes !== undefined && totalBytes > 0;
    const percentage = hasTotal ? Math.min((bytes / totalBytes) * 100, 100).toFixed(2) : '0.00';

    if (hasTotal) {
        const totalMB = (totalBytes / (1024 * 1024)).toFixed(2);
        return `${sizeMB}/${totalMB}MiB(${percentage}%) ${speedMBps}MiB/s`;
    }

    return `${sizeMB}MiB(${percentage}%) ${speedMBps}MiB/s`;
}

class ScopeFormatter {
    constructor(private readonly useColor = supportsColor()) {}

    prefix(scope: string): string {
        if (!this.useColor) return `[${scope}]`;
        const color = SCOPE_COLORS.get(scope) || '\x1b[37m';
        return `${color}[${scope}]\x1b[0m`;
    }

    message(scope: string, message: string): string {
        return `${this.prefix(scope)} ${message}`;
    }

    progressPrefix(prefix: string): string {
        const match = prefix.match(/^\[([^\]]+)\](.*)$/);
        if (!match) return prefix;
        return `${this.prefix(match[1])}${match[2]}`;
    }
}

class TerminalWriter {
    private progressActive = false;

    constructor(private readonly interactive = isInteractiveTerminal()) {}

    log(level: LogLevel, message: string, ...args: unknown[]): void {
        if (this.progressActive) {
            this.endProgressLine();
        }
        const fn = level === 'info' ? console.log : level === 'warn' ? console.warn : console.error;
        fn(message, ...args);
    }

    progress(message: string, newline = false): void {
        if (this.interactive) {
            this.progressActive = !newline;
            process.stdout.write(`\r\x1b[K${message}${newline ? '\n' : ''}`);
        } else {
            console.log(message);
        }
    }

    endProgressLine(): void {
        if (this.interactive) {
            this.progressActive = false;
            process.stdout.write('\n');
        }
    }

    get isInteractive(): boolean {
        return this.interactive;
    }
}

abstract class ThrottledProgressLogger {
    private lastLogTime = Date.now();

    constructor(
        protected readonly writer: TerminalWriter,
        protected readonly throttleMs: number
    ) {}

    protected write(message: string, newline = false): void {
        this.writer.progress(message, newline);
    }

    protected shouldLog(): boolean {
        const now = Date.now();
        if (now - this.lastLogTime < this.throttleMs) return false;
        this.lastLogTime = now;
        return true;
    }
}

class TransferLogger extends ThrottledProgressLogger {
    private readonly startTime = Date.now();
    private lastRenderedBytes?: number;

    constructor(
        writer: TerminalWriter,
        private readonly prefix: string,
        private readonly totalBytes?: number
    ) {
        super(writer, writer.isInteractive ? 200 : 1000);
    }

    private message(bytes: number): string {
        const elapsed = (Date.now() - this.startTime) / 1000;
        return `${this.prefix} ${formatTransferStats(bytes, elapsed, this.totalBytes)}`;
    }

    progress(bytes: number): this {
        if (this.shouldLog()) {
            this.lastRenderedBytes = bytes;
            this.write(this.message(bytes));
        }
        return this;
    }

    complete(bytes: number): void {
        if (bytes <= 0) return;
        if (this.lastRenderedBytes === bytes) {
            this.writer.endProgressLine();
            return;
        }
        this.lastRenderedBytes = bytes;
        this.write(this.message(bytes), true);
    }
}

class CounterLogger extends ThrottledProgressLogger {
    private readonly startTime = Date.now();
    private readonly prefix: string;
    private lastLoggedBucket = 0;
    private lastLoggedCount = 0;
    private readonly bucketSize: number;

    constructor(
        writer: TerminalWriter,
        private readonly formatter: ScopeFormatter,
        private readonly scope: string,
        label: string,
        private readonly totalItems: number,
        private readonly totalBytes?: number,
        private readonly action?: string
    ) {
        super(writer, 200);
        this.bucketSize = writer.isInteractive ? 0 : 10;
        this.prefix = this.formatter.progressPrefix(`[${scope}] ${label}`);
    }

    private elapsedSeconds(): number {
        return (Date.now() - this.startTime) / 1000;
    }

    progress(current: number, bytes?: number): this {
        const percent = (current / this.totalItems) * 100;
        const bucket = this.bucketSize > 0 ? Math.floor(percent / this.bucketSize) : 0;

        if (bytes !== undefined && this.totalBytes !== undefined) {
            const shouldLog = this.writer.isInteractive
                ? this.shouldLog()
                : bucket > this.lastLoggedBucket;
            if (shouldLog) {
                const elapsed = this.elapsedSeconds();
                const speedMiBs = bytes / (1024 * 1024) / elapsed;
                this.write(
                    `${this.prefix} ${current}/${this.totalItems}(${percent.toFixed(2)}%) ${speedMiBs.toFixed(2)}MiB/s`,
                    false
                );
                this.lastLoggedBucket = bucket;
                this.lastLoggedCount = current;
            }
        } else if (this.shouldLog()) {
            this.write(
                `${this.prefix} ${current}/${this.totalItems}(${percent.toFixed(2)}%)`,
                false
            );
            this.lastLoggedCount = current;
        }
        return this;
    }

    complete(stats: { valid?: number; invalid?: number; missing?: number; bytes?: number }): void {
        const elapsed = this.elapsedSeconds();

        if (this.lastLoggedCount < this.totalItems) {
            const pct = '100.00';
            const suffix =
                this.totalBytes !== undefined
                    ? ` ${(this.totalBytes / (1024 * 1024) / elapsed).toFixed(2)}MiB/s`
                    : '';
            this.write(
                `${this.prefix} ${this.totalItems}/${this.totalItems}(${pct}%)${suffix}`,
                false
            );
        }
        this.writer.endProgressLine();
        const { valid, invalid, missing, bytes } = stats;

        if (valid !== undefined && invalid !== undefined && missing !== undefined) {
            const isValid = invalid === 0 && missing === 0;
            const message = isValid
                ? this.formatter.message(this.scope, `validation complete files_matched=${valid}`)
                : this.formatter.message(
                      this.scope,
                      `validation failed valid=${valid} invalid=${invalid} missing=${missing} total=${this.totalItems}`
                  );
            this.writer.log('info', message);
        }

        if (bytes !== undefined && this.action) {
            const sizeMiB = (bytes / (1024 * 1024)).toFixed(2);
            this.writer.log(
                'info',
                this.formatter.message(
                    this.scope,
                    `${this.action} size_mib=${sizeMiB} bytes=${bytes}`
                )
            );
            this.writer.log(
                'info',
                this.formatter.message(
                    this.scope,
                    `${this.action} complete seconds=${elapsed.toFixed(2)}`
                )
            );
        }
    }
}

export class Logger {
    private readonly formatter = new ScopeFormatter();
    private readonly writer = new TerminalWriter();

    info(scope: string, message: string, ...args: unknown[]): void {
        this.writer.log('info', this.formatter.message(scope, message), ...args);
    }

    warn(scope: string, message: string, ...args: unknown[]): void {
        this.writer.log('warn', this.formatter.message(scope, message), ...args);
    }

    error(scope: string, message: string, ...args: unknown[]): void {
        this.writer.log('error', this.formatter.message(scope, message), ...args);
    }

    transfer(prefix: string, totalBytes?: number): TransferLogger {
        return new TransferLogger(this.writer, this.formatter.progressPrefix(prefix), totalBytes);
    }

    counter(
        scope: string,
        label: string,
        totalItems: number,
        totalBytes?: number,
        action?: string
    ): CounterLogger {
        return new CounterLogger(
            this.writer,
            this.formatter,
            scope,
            label,
            totalItems,
            totalBytes,
            action
        );
    }
}

export const logger = new Logger();
