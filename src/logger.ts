import { copyFileSync, existsSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'fs';
import { basename, dirname, extname, join } from 'path';

import { LogLevel } from './types.js';
import * as constants from './constants.js';

export const LOG_LEVELS: Record<LogLevel, number> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
};

export const DEFAULT_LOG_LEVEL: LogLevel = 'info';

// prefix used when logger.enablePrefix(true) is set
export const LEVEL_PREFIXES: Record<LogLevel, string> = {
  debug: '[DBG]',
  info : '[INF]',
  warn : '[WRN]',
  error: '[ERR]',
};

// ANSI colors per level (log = no color / white)
export const LEVEL_COLORS: Record<LogMethod, string> = {
  debug: '\x1b[90m', // bright black 
  info : '\x1b[36m', // bright cyan 
  warn : '\x1b[33m', // yellow
  error: '\x1b[91m', // bright red
  log  : '',
};

const RESET = '\x1b[0m';

// the levels a Logger can emit, including raw (unfiltered) log lines
export type LogMethod = 'log' | LogLevel;

// intercepts every emitted line instead of writing to the console
export type LogOutput = (level: LogMethod, args: unknown[]) => void;

// a `[ClassName.method]` tag (contains a dot). other markers without a dot are not tags and are kept as-is.
const TAG_RE = /^\[[^\]]+\.[^\]]+\]$/;

// shared output mode applied to every Logger instance (console vs daemon):
// console strips [ClassName.method] tags, never prefixes [LEVEL], and leaves
// timestamps off; the daemon (marvin serve) prefixes [LEVEL], keeps the tags,
// and prepends an ISO timestamp to every console/journal line.
const sharedMode = { prefix: false, stripTags: true, timestamp: false };

// flip the mode for every Logger (existing and future instances)
export function setLoggerMode(mode: { prefix?: boolean; stripTags?: boolean; timestamp?: boolean }): void {
  if (mode.prefix !== undefined) {
    sharedMode.prefix = mode.prefix;
  }
  if (mode.stripTags !== undefined) {
    sharedMode.stripTags = mode.stripTags;
  }
  if (mode.timestamp !== undefined) {
    sharedMode.timestamp = mode.timestamp;
  }
}

// second-precision UTC timestamp used by daemon console lines and the file
// sink: `2026-12-03T17:24:04`. milliseconds add noise and the trailing `Z`
// is redundant because every daemon timestamp is UTC.
export function formatTimestamp(date: Date = new Date()): string {
  return date.toISOString().slice(0, 19);
}

// the sink every Logger writes to when no `output` override is passed: the
// real console by default; tests and daemon consumers can swap it in one call.
// colors are applied here so setDefaultOutput captures stay uncolored. it is
// exported so tests can restore it after the test preload swaps in a silent sink.
export const consoleOutput: LogOutput = (level, args) => {
  // daemon output (and journal) needs a timestamp on every line; interactive
  // CLI output stays untouched. the file sink timestamps independently.
  const out = sharedMode.timestamp
    ? [`[${formatTimestamp()}]`, ...args]
    : args;
  const color = LEVEL_COLORS[level];
  // honor NO_COLOR and non-TTY without forcing colors; tests swap the sink
  if (color && !process.env.NO_COLOR) {
    const colored = [...out] as unknown[];
    // don't paint the timestamp: color the first real argument instead
    const first = sharedMode.timestamp ? 1 : 0;
    if (first < colored.length && typeof colored[first] === 'string') {
      colored[first] = color + (colored[first] as string);
    } else {
      colored.splice(first, 0, color);
    }
    const last = colored.length - 1;
    if (typeof colored[last] === 'string') {
      colored[last] = (colored[last] as string) + RESET;
    } else {
      colored.push(RESET);
    }
    (console[level] as (...a: unknown[]) => void)(...colored);
    return;
  }
  console[level](...out);
};

let defaultOutput: LogOutput = consoleOutput;

// `2026.12.05.09.41.07` - sortable, filesystem-safe archive stamp
function archiveStamp(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
    pad(date.getHours()),
    pad(date.getMinutes()),
    pad(date.getSeconds()),
  ].join('.');
}

// keep only the newest LOG_ARCHIVE_MAX_FILES archives, drop the rest
function pruneArchives(dir: string, base: string, ext: string): void {
  const live = `${base}${ext}`;
  const archives = readdirSync(dir)
    // `marvin.log` also matches the prefix/suffix; it is the live file
    .filter((name) => name !== live && name.startsWith(`${base}.`) && name.endsWith(ext))
    .sort()
    .reverse();

  for (const name of archives.slice(constants.LOG_ARCHIVE_MAX_FILES)) {
    rmSync(join(dir, name), { force: true });
  }
}

// The supervisor (systemd `StandardOutput=append:`) owns marvin.log. Archiving
// copies the live file to `marvin.YYYY.MM.DD.HH.mm.ss.log` and rewrites the
// live file with just its last lines: never a rename, because the open fd must
// keep pointing at the same inode. Errors are swallowed so a full or read-only
// disk can never take the daemon down. Returns the archive path, if any.
export function archiveLogFile(path: string, now: Date = new Date()): string | undefined {
  try {
    if (!existsSync(path)) return undefined;
    if (statSync(path).size === 0) return undefined;

    // read only the tail, so a huge log never lands in memory
    const raw = readFileSync(path);
    const tail = raw.subarray(Math.max(0, raw.length - constants.LOG_ARCHIVE_TAIL_BYTES)).toString('utf8');
    const lines = tail.split('\n').filter((line) => line.length > 0);
    const kept = lines.slice(-constants.LOG_ARCHIVE_KEEP_LINES).join('\n');

    const dir = dirname(path);
    const ext = extname(path);
    const base = basename(path, ext);
    const archive = join(dir, `${base}.${archiveStamp(now)}${ext}`);

    copyFileSync(path, archive);
    writeFileSync(path, kept ? `${kept}\n` : '');

    pruneArchives(dir, base, ext);
    return archive;
  } catch {
    return undefined;
  }
}

// swap the default sink for every Logger (existing and future instances),
// like setLoggerMode does for prefix/stripTags. returns a no-arg `restore`
// thunk that puts the previous sink back, so tests + the daemon capture lines
// without leaking the swap to other tests.
export function setDefaultOutput(output: LogOutput): () => void {
  const prev = defaultOutput;
  defaultOutput = output;
  return () => { defaultOutput = prev; };
}

// would a message at `level` be emitted when the logger is at `current`?
export function shouldLog(level: LogLevel, current: LogLevel): boolean {
  return LOG_LEVELS[level] >= LOG_LEVELS[current];
}

// resolve the effective level: env var (MARVIN_LOG_LEVEL) > default
export function resolveLogLevel(): LogLevel {
  const env = process.env.MARVIN_LOG_LEVEL as LogLevel | undefined;
  if (env && LOG_LEVELS[env] !== undefined) {
    return env;
  }
  return DEFAULT_LOG_LEVEL;
}

// instance logger: debug/info/warn/error are level-filtered (and optionally
// prefixed with [LEVEL]); log is raw/unfiltered output (e.g. `marvin logs`).
// an `output` override (e.g. Slack) can capture lines instead of printing.
// prefix/stripTags fall back to the shared mode (setLoggerMode), so `marvin
// serve` can switch every logger to daemon output in one call; without an
// `output` override the shared default sink (setDefaultOutput) is used.
export class Logger {
  // undefined = resolve from MARVIN_LOG_LEVEL on every emit, so `--log-level`
  // (set at runtime in marvin.loadFlags) is honored without extra wiring
  private level: LogLevel | undefined;
  private prefixEnabled: boolean | undefined;
  private stripTags: boolean | undefined;
  private output: LogOutput;

  constructor(opts: { level?: LogLevel; prefix?: boolean; stripTags?: boolean; output?: LogOutput } = {}) {
    this.level = opts.level;
    this.prefixEnabled = opts.prefix;
    this.stripTags = opts.stripTags;
    this.output = opts.output ?? ((level, args) => {
      defaultOutput(level, args);
    });
  }

  getLevel(): LogLevel {
    return this.level ?? resolveLogLevel();
  }

  setLevel(level: LogLevel): void {
    if (LOG_LEVELS[level] !== undefined) {
      this.level = level;
    }
  }

  enablePrefix(enabled: boolean = true): void {
    this.prefixEnabled = enabled;
  }

  isPrefixEnabled(): boolean {
    return this.prefixEnabled ?? sharedMode.prefix;
  }

  setStripTags(enabled: boolean): void {
    this.stripTags = enabled;
  }

  isStripTags(): boolean {
    return this.stripTags ?? sharedMode.stripTags;
  }

  // raw output, never filtered (mirrors console.log)
  log(...args: unknown[]): void {
    this.output('log', args);
  }

  debug(...args: unknown[]): void {
    this.emit('debug', args);
  }

  info(...args: unknown[]): void {
    this.emit('info', args);
  }

  warn(...args: unknown[]): void {
    this.emit('warn', args);
  }

  error(...args: unknown[]): void {
    this.emit('error', args);
  }

  private emit(level: LogLevel, args: unknown[]) {
    if (!shouldLog(level, this.getLevel())) {
      return;
    }
    let out = args;
    if (this.isPrefixEnabled()) {
      out = [LEVEL_PREFIXES[level], ...out];
    }
    if (this.isStripTags()) {
      out = out.filter((a) => !(typeof a === 'string' && TAG_RE.test(a)));
    }
    this.output(level, out);
  }
}

// module-level logger for code without a class instance (e.g. helpers)
export const logger = new Logger();
export default logger;
