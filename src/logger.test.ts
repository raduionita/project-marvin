import { test, expect } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Logger, logger, resolveLogLevel, shouldLog, LEVEL_PREFIXES, setLoggerMode, setDefaultOutput, addDefaultOutput, createFileSink, consoleOutput, formatTimestamp, LogMethod, LogOutput } from './logger.js';

test('resolveLogLevel reads MARVIN_LOG_LEVEL and falls back to default', () => {
  const prev = process.env.MARVIN_LOG_LEVEL;
  try {
    process.env.MARVIN_LOG_LEVEL = 'error';
    expect(resolveLogLevel()).toBe('error');

    delete process.env.MARVIN_LOG_LEVEL;
    expect(resolveLogLevel()).toBe('info');

    process.env.MARVIN_LOG_LEVEL = 'bogus' as any;
    expect(resolveLogLevel()).toBe('info');
  } finally {
    if (prev === undefined) {
      delete process.env.MARVIN_LOG_LEVEL;
    } else {
      process.env.MARVIN_LOG_LEVEL = prev;
    }
  }
});

test('shouldLog respects the level threshold', () => {
  expect(shouldLog('debug', 'info')).toBe(false);
  expect(shouldLog('info', 'info')).toBe(true);
  expect(shouldLog('warn', 'error')).toBe(false);
  expect(shouldLog('error', 'error')).toBe(true);
  expect(shouldLog('info', 'debug')).toBe(true);
});

test('LEVEL_PREFIXES matches the [LEVEL] format', () => {
  expect(LEVEL_PREFIXES).toEqual({ debug: '[DBG]', info: '[INF]', warn: '[WRN]', error: '[ERR]' });
});

test('Logger default level follows the env and filters debug', () => {
  const prev = process.env.MARVIN_LOG_LEVEL;
  try {
    delete process.env.MARVIN_LOG_LEVEL;

    const lines: { level: LogMethod; args: unknown[] }[] = [];
    const out: LogOutput = (level, args) => lines.push({ level, args });
    const lg = new Logger({ output: out });

    expect(lg.getLevel()).toBe('info');
    lg.debug('hidden');
    lg.info('shown');
    lg.warn('warned');

    expect(lines.map(l => l.level)).toEqual(['info', 'warn']);
    expect(lines[0]!.args[0]).toBe('shown');
  } finally {
    if (prev === undefined) {
      delete process.env.MARVIN_LOG_LEVEL;
    } else {
      process.env.MARVIN_LOG_LEVEL = prev;
    }
  }
});

test('Logger.setLevel toggles filtering at runtime', () => {
  const lines: { level: LogMethod; args: unknown[] }[] = [];
  const out: LogOutput = (level, args) => lines.push({ level, args });
  const lg = new Logger({ output: out, level: 'error' });

  lg.info('no');
  lg.error('yes');
  expect(lg.getLevel()).toBe('error');
  expect(lines.map(l => l.level)).toEqual(['error']);

  lg.setLevel('info');
  lg.info('now yes');
  expect(lines.map(l => l.level)).toEqual(['error', 'info']);
});

test('Logger.log is raw and never filtered', () => {
  const lines: { level: LogMethod; args: unknown[] }[] = [];
  const out: LogOutput = (level, args) => lines.push({ level, args });
  const lg = new Logger({ output: out, level: 'error' });

  lg.log('raw output');
  expect(lg.getLevel()).toBe('error');
  expect(lines).toEqual([{ level: 'log', args: ['raw output'] }]);
});

test('Logger.enablePrefix prefixes emitted lines with [LEVEL]', () => {
  const lines: { level: LogMethod; args: unknown[] }[] = [];
  const out: LogOutput = (level, args) => lines.push({ level, args });
  const lg = new Logger({ output: out, level: 'debug' });

  expect(lg.isPrefixEnabled()).toBe(false);
  lg.enablePrefix();
  expect(lg.isPrefixEnabled()).toBe(true);

  lg.debug('d');
  lg.info('i');
  lg.warn('w');

  expect(lines[0]!.args[0]).toBe('[DBG]');
  expect(lines[1]!.args[0]).toBe('[INF]');
  expect(lines[2]!.args[0]).toBe('[WRN]');
  expect(lines[0]!.args[1]).toBe('d');

  lg.enablePrefix(false);
  expect(lg.isPrefixEnabled()).toBe(false);
});

test('Logger strips leading [ClassName.method] tags by default', () => {
  const lines: { level: LogMethod; args: unknown[] }[] = [];
  const out: LogOutput = (level, args) => lines.push({ level, args });
  const lg = new Logger({ output: out, level: 'info' });

  lg.info('[SlackChannel.onConnected]', 'connected!');
  lg.warn('[Marvin.execCommand]', 'unknown command:', 'foo');
  lg.error('[SlackChannel.onError]', new Error('boom'));

  expect(lines[0]!.args).toEqual(['connected!']);
  expect(lines[1]!.args).toEqual(['unknown command:', 'foo']);
  expect(lines[2]!.args[0]).toBeInstanceOf(Error);
});

test('Logger.setStripTags(false) keeps the tags', () => {
  const lines: { level: LogMethod; args: unknown[] }[] = [];
  const out: LogOutput = (level, args) => lines.push({ level, args });
  const lg = new Logger({ output: out, level: 'info' });

  expect(lg.isStripTags()).toBe(true);
  lg.setStripTags(false);
  expect(lg.isStripTags()).toBe(false);

  lg.info('[SlackChannel.onConnected]', 'connected!');

  expect(lines[0]!.args).toEqual(['[SlackChannel.onConnected]', 'connected!']);
});

test('setLoggerMode flips every Logger instance (daemon mode)', () => {
  const lines: { level: LogMethod; args: unknown[] }[] = [];
  const out: LogOutput = (level, args) => lines.push({ level, args });
  const lg = new Logger({ output: out, level: 'info' });

  setLoggerMode({ prefix: true, stripTags: false });
  try {
    expect(lg.isPrefixEnabled()).toBe(true);
    expect(lg.isStripTags()).toBe(false);

    lg.info('[SlackChannel.onConnected]', 'connected!');

    expect(lines[0]!.args).toEqual(['[INF]', '[SlackChannel.onConnected]', 'connected!']);
  } finally {
    setLoggerMode({ prefix: false, stripTags: true });
  }
});

test('setLoggerMode daemon timestamps console output only when enabled', () => {
  const prevNoColor = process.env.NO_COLOR;
  const originalInfo = console.info;
  const captured: unknown[][] = [];
  process.env.NO_COLOR = '1';
  console.info = (...args: unknown[]) => { captured.push(args); };
  // the test preload silences the shared sink; restore the real console sink
  const restoreSink = setDefaultOutput(consoleOutput);

  try {
    // interactive mode: no timestamp
    setLoggerMode({ prefix: false, stripTags: true, timestamp: false });
    new Logger({ level: 'info' }).info('hello');
    expect(captured[0]).toEqual(['hello']);

    // daemon mode: ISO timestamp before the [LEVEL] prefix and tag
    setLoggerMode({ prefix: true, stripTags: false, timestamp: true });
    new Logger({ level: 'info' }).info('[ServeCommand.exec]', 'online');

    expect(captured[1]![0]).toMatch(/^\[\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\]$/);
    expect(captured[1]![1]).toBe('[INF]');
    expect(captured[1]![2]).toBe('[ServeCommand.exec]');
    expect(captured[1]![3]).toBe('online');
  } finally {
    restoreSink();
    console.info = originalInfo;
    setLoggerMode({ prefix: false, stripTags: true, timestamp: false });
    if (prevNoColor === undefined) {
      delete process.env.NO_COLOR;
    } else {
      process.env.NO_COLOR = prevNoColor;
    }
  }
});

test('formatTimestamp drops milliseconds and the timezone suffix', () => {
  expect(formatTimestamp(new Date('2026-12-03T17:24:04.649Z'))).toBe('2026-12-03T17:24:04');
});

test('Logger uses the shared default output when no override is set', () => {
  const captured: unknown[][] = [];
  const prev = setDefaultOutput((_level, args) => { captured.push(args); });
  try {
    const lg = new Logger({ level: 'info' });
    lg.info('hello', 42);
  } finally {
    setDefaultOutput(prev);
  }

  expect(captured.length).toBe(1);
  expect(captured[0]).toEqual(['hello', 42]);
});

test('default exported logger is a Logger instance', () => {
  expect(logger).toBeInstanceOf(Logger);
  expect(logger.getLevel()).toBe(resolveLogLevel());
});


// ==================== file sink ====================

test('createFileSink appends plain timestamped lines and creates the directory', () => {
  const work = mkdtempSync(join(tmpdir(), 'marvin-log-'));
  const path = join(work, 'logs', 'marvin.log');
  const sink = createFileSink({ path });

  sink('info', ['[INF]', '[SlackChannel.sendMessage]', 'hello', 42]);

  const line = readFileSync(path, 'utf-8').trim();
  expect(line).toMatch(/^\[\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\] \[INF\] \[SlackChannel.sendMessage\] hello 42$/);
  expect(line).not.toContain('\x1b[');
  rmSync(work, { recursive: true, force: true });
});

test('createFileSink rotates the log once it passes maxBytes', () => {
  const work = mkdtempSync(join(tmpdir(), 'marvin-log-'));
  const path = join(work, 'marvin.log');
  const sink = createFileSink({ path, maxBytes: 40, maxFiles: 7 });

  sink('info', ['first line that is definitely longer than forty bytes']);
  expect(existsSync(`${path}.1`)).toBe(true);
  expect(readFileSync(`${path}.1`, 'utf-8')).toContain('first line');

  // the next write starts a fresh file
  sink('info', ['second']);
  expect(readFileSync(path, 'utf-8')).toContain('second');
  rmSync(work, { recursive: true, force: true });
});

test('createFileSink keeps only maxFiles archives', () => {
  const work = mkdtempSync(join(tmpdir(), 'marvin-log-'));
  const path = join(work, 'marvin.log');
  const sink = createFileSink({ path, maxBytes: 1, maxFiles: 3 });

  for (let i = 0; i < 6; i++) sink('info', [`line ${i}`]);

  expect(existsSync(`${path}.1`)).toBe(true);
  expect(existsSync(`${path}.2`)).toBe(true);
  expect(existsSync(`${path}.3`)).toBe(true);
  expect(existsSync(`${path}.4`)).toBe(false);
  // newest archive holds the most recent rotated line
  expect(readFileSync(`${path}.1`, 'utf-8')).toContain('line 5');
  rmSync(work, { recursive: true, force: true });
});

test('addDefaultOutput tees the existing sink and the file', () => {
  const work = mkdtempSync(join(tmpdir(), 'marvin-log-'));
  const path = join(work, 'marvin.log');
  const captured: unknown[][] = [];
  const restoreSink = setDefaultOutput((_level, args) => { captured.push(args); });
  const restoreTee = addDefaultOutput(createFileSink({ path }));

  try {
    const lg = new Logger({ level: 'info' });
    lg.info('hello', 'world');
  } finally {
    restoreTee();
    restoreSink();
  }

  expect(captured).toEqual([['hello', 'world']]);
  expect(readFileSync(path, 'utf-8')).toContain('hello world');
  rmSync(work, { recursive: true, force: true });
});
