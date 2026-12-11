import { expect, test } from 'vitest';

import { formatTransferStats, Logger, sanitizeCommandOutput } from '../scripts/log';

test('formatTransferStats formats bytes without totalBytes', () => {
    const result = formatTransferStats(10 * 1024 * 1024, 1);
    expect(result).toBe('10.00MiB(0.00%) 10.00MiB/s');
});

test('formatTransferStats formats bytes with totalBytes', () => {
    const result = formatTransferStats(5 * 1024 * 1024, 2, 10 * 1024 * 1024);
    expect(result).toBe('5.00/10.00MiB(50.00%) 2.50MiB/s');
});

test('formatTransferStats handles small values', () => {
    const result = formatTransferStats(1024, 1);
    expect(result).toBe('0.00MiB(0.00%) 0.00MiB/s');
});

test('formatTransferStats handles zero elapsed time', () => {
    const bytes = 1024 * 1024;
    const result = formatTransferStats(bytes, 0);
    expect(result).toBe('1.00MiB(0.00%) 0.00MiB/s');
});

test('formatTransferStats caps percentage at 100%', () => {
    const result = formatTransferStats(15 * 1024 * 1024, 1, 10 * 1024 * 1024);
    expect(result).toBe('15.00/10.00MiB(100.00%) 15.00MiB/s');
});

test('Logger clears progress line before writing log output', () => {
    const logger = new Logger();
    const outputs: string[] = [];

    const originalLog = console.log;
    console.log = (...args: unknown[]) => {
        outputs.push(args.join(' '));
    };

    try {
        const transfer = logger.transfer('[test] uploading', 1000);

        transfer.progress(500);

        logger.info('test', 'log message during progress');

        transfer.complete(1000);

        expect(outputs.some((o) => o.includes('log message during progress'))).toBe(true);
    } finally {
        console.log = originalLog;
    }
});

test('sanitizeCommandOutput collapses carriage-return updates, strips control noise, and preserves SGR colors', () => {
    const raw = [
        '\r\n',
        '\x1b[96m\x1b[1m\u200b\x1b[22m\x1b[39m',
        '\x1b[33m⠋\x1b[39m Uploading...\r\x1b[2K\x1b[1G\x1b[32m✔\x1b[39m Finished uploading\r',
        '  0 12.84M   0  0\r 50 12.84M   0  6.42M\r100 12.84M 100 12.84M',
        '\x1b[?25l',
        '',
        '',
        'Deploy is live!\r\n',
        '\u200b'
    ].join('\n');

    expect(sanitizeCommandOutput(raw)).toBe(
        [
            '\x1b[32m✔\x1b[39m Finished uploading',
            '100 12.84M 100 12.84M',
            '',
            'Deploy is live!'
        ].join('\n')
    );
});
