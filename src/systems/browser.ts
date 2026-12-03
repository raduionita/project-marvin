import { spawn, type ChildProcess } from 'child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'fs';
import { tmpdir } from 'os';
import { delimiter, join } from 'path';

import { connect, launch } from 'puppeteer-core';
import type { Browser, HTTPRequest, Page } from 'puppeteer-core';

import { System } from '../types.js';
import * as constants from '../constants.js';
import { delay } from '../helpers/index.js';
import logger from '../logger.js';

type BrowserMode = 'none' | 'obscura' | 'chrome';

export interface ReadyInfo {
  host: string;
  port: number;
  websocketPath: string;
}

const CHROME_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.7727.56 Safari/537.36';

const CHROME_ARGS = [
  // for docker/ci/root env, chrome won't start sandbox w/o these
  '--no-sandbox',
  '--disable-setuid-sandbox',
  // /dev/shm (tiny 64MB in containers), chrome uses it for cache, can cause crashes
  '--disable-dev-shm-usage',
  // no rendering
  '--disable-gpu',
  '--disable-accelerated-2d-canvas',
  // disable chrome features/subsystems
  '--disable-extensions',
  '--disable-component-update',
  '--disable-default-apps',
  '--disable-sync',
  '--disable-translate',
  '--disable-background-networking',
  '--disable-breakpad',
  '--no-first-run',
  // disable process forking
  '--no-zygote',
  // os-level window size
  '--window-size=800,600',
  // mute audio
  '--mute-audio',
];

// obscura serve ... flags. `--port 0` lets the OS pick a free port and
// `--ready-file` tells us the actual endpoint. `--workers 1` is required by
// obscura when using --port 0. The SSRF guard is left enabled on purpose:
// browsing loopback/RFC1918/link-local addresses is not allowed.
export function buildServeArgs(readyFile: string, stealth: boolean): string[] {
  return [
    'serve',
    '--host', '127.0.0.1',
    '--port', '0',
    '--ready-file', readyFile,
    '--workers', '1',
    ...(stealth ? ['--stealth'] : []),
  ];
}

export function parseReadyFile(raw: string): ReadyInfo {
  const data = JSON.parse(raw) as {
    host?: unknown;
    port?: unknown;
    websocket_path?: unknown;
  };

  if (typeof data.host !== 'string' || !data.host) {
    throw new Error('obscura ready file: missing host');
  }
  if (typeof data.port !== 'number' || !Number.isInteger(data.port) || data.port <= 0) {
    throw new Error('obscura ready file: invalid port');
  }

  let websocketPath = typeof data.websocket_path === 'string' && data.websocket_path
    ? data.websocket_path
    : '/devtools/browser';
  if (!websocketPath.startsWith('/')) websocketPath = `/${websocketPath}`;

  return { host: data.host, port: data.port, websocketPath };
}

export function readyFileToWs(info: ReadyInfo): string {
  const host = info.host.includes(':') && !info.host.startsWith('[')
    ? `[${info.host}]`
    : info.host;
  return `ws://${host}:${info.port}${info.websocketPath}`;
}

function isFile(path: string): boolean {
  try {
    return existsSync(path) && statSync(path).isFile();
  } catch {
    return false;
  }
}

// reject after `ms` so a hung CDP call cannot block the AI loop forever
function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });

  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function which(name: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | undefined {
  const ext = platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  const paths = (env.PATH || '').split(delimiter);
  for (const dir of paths) {
    if (!dir) continue;
    for (const suffix of ext) {
      const candidate = join(dir, `${name}${suffix}`);
      if (isFile(candidate)) return candidate;
    }
  }
  return undefined;
}

// Obscura always lives inside Marvin's install dir, managed by install.sh.
// There is no env override: the app decides where its browser lives.
export function resolveObscura(
  root: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const bin = platform === 'win32' ? 'obscura.exe' : 'obscura';
  const candidate = join(root, 'vendor', 'obscura', bin);

  if (isFile(candidate)) return candidate;

  throw new Error('obscura binary not found (run install.sh)');
}

export function resolveChrome(
  explicit: string | undefined,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): string {
  // explicit paths and PATH entries win over well-known install locations
  const explicitCandidates: string[] = [];
  if (explicit) explicitCandidates.push(explicit);
  if (env.CHROME_PATH) explicitCandidates.push(env.CHROME_PATH);
  if (env.PUPPETEER_EXECUTABLE_PATH) explicitCandidates.push(env.PUPPETEER_EXECUTABLE_PATH);
  for (const candidate of explicitCandidates) {
    if (isFile(candidate)) return candidate;
  }

  for (const name of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'chrome']) {
    const fromPath = which(name, env, platform);
    if (fromPath) return fromPath;
  }

  const candidates: string[] = [];
  if (platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    );
  } else if (platform === 'linux') {
    candidates.push(
      '/usr/bin/chromium-browser',
      '/usr/bin/chromium',
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
    );
  } else if (platform === 'win32') {
    const programFiles = env.ProgramFiles || 'C:\\Program Files';
    const programFilesX86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const localAppData = env.LOCALAPPDATA || '';
    candidates.push(
      join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(programFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    );
    if (localAppData) {
      candidates.push(join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe'));
    }
  }

  for (const candidate of candidates) {
    if (isFile(candidate)) return candidate;
  }

  throw new Error('chrome binary not found (set CHROME_PATH or install Chrome)');
}

export default class BrowserSystem extends System {
  private browser: Browser | undefined;
  private mode: BrowserMode = 'none';
  private child: ChildProcess | undefined;
  private readyDir: string | undefined;
  private readyFile: string | undefined;
  private stderrTail: string[] = [];
  private startupError: string | undefined;

  public async load(): Promise<void> {
    logger.debug('[BrowserSystem.load]');

    // obscura: spawn a child, wait for its ready file, then connect over cdp
    try {
      await this.startObscura();
      this.mode = 'obscura';
      return;
    } catch (err) {
      logger.warn('[BrowserSystem.load]', 'obscura unavailable:', err);
      await this.stopObscura();
      this.mode = 'none';
    }

    // chrome fallback: the old headless chrome path, without stealth
    try {
      await this.startChrome();
      this.mode = 'chrome';
      return;
    } catch (err) {
      logger.warn('[BrowserSystem.load]', 'chrome fallback unavailable; web tools disabled:', err);
      this.mode = 'none';
    }
  }

  private async startObscura(): Promise<void> {
    const executable = resolveObscura(this.engine.root);

    this.readyDir = mkdtempSync(join(tmpdir(), 'marvin-obscura-'));
    this.readyFile = join(this.readyDir, 'ready.json');
    this.stderrTail = [];
    this.startupError = undefined;

    const args = buildServeArgs(this.readyFile, true);
    logger.debug('[BrowserSystem.startObscura]', `spawning ${executable}`);

    this.child = spawn(executable, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    // spawn failures (ENOENT/EACCES/...) are emitted asynchronously; without a
    // listener Node would crash instead of falling back to Chrome
    this.child.once('error', (err) => {
      this.startupError = err.message;
    });

    this.child.stdout?.on('data', (chunk: Buffer) => {
      const line = chunk.toString().trim();
      if (line) logger.debug('[BrowserSystem.obscura]', line);
    });
    this.child.stderr?.on('data', (chunk: Buffer) => {
      const line = chunk.toString();
      this.stderrTail.push(line);
      if (this.stderrTail.length > 20) this.stderrTail.shift();
      const trimmed = line.trim();
      if (trimmed) logger.debug('[BrowserSystem.obscura]', trimmed);
    });

    const info = await this.waitForReady();
    const endpoint = readyFileToWs(info);
    this.browser = await this.connectWithRetry(endpoint);

    logger.info(`obscura connected at ${endpoint}`);
  }

  private async waitForReady(): Promise<ReadyInfo> {
    const started = Date.now();

    while (Date.now() - started < constants.BROWSER_START_TIMEOUT_MS) {
      if (this.startupError) {
        throw new Error(`obscura failed to start: ${this.startupError}`);
      }

      // a process killed by a signal has exitCode === null and signalCode set
      const child = this.child;
      if (child) {
        if (child.exitCode !== null && child.exitCode !== undefined) {
          throw new Error(`obscura exited with ${child.exitCode}: ${this.stderrTail.join('')}`);
        }
        if (child.signalCode) {
          throw new Error(`obscura was killed by ${child.signalCode}: ${this.stderrTail.join('')}`);
        }
      }

      if (this.readyFile && existsSync(this.readyFile)) {
        try {
          return parseReadyFile(readFileSync(this.readyFile, 'utf8'));
        } catch {
          // the ready file may still be settling; retry
        }
      }

      await delay(constants.BROWSER_READY_POLL_MS);
    }

    throw new Error(`obscura did not become ready: ${this.stderrTail.join('')}`);
  }

  private async connectWithRetry(endpoint: string): Promise<Browser> {
    let lastError: unknown;

    for (let attempt = 0; attempt < constants.BROWSER_CONNECT_RETRIES; attempt++) {
      try {
        return await withTimeout(
          connect({ browserWSEndpoint: endpoint }),
          constants.BROWSER_CONNECT_TIMEOUT_MS,
          `cdp connect timed out after ${constants.BROWSER_CONNECT_TIMEOUT_MS}ms`,
        );
      } catch (err) {
        lastError = err;
        await delay(constants.BROWSER_CONNECT_RETRY_MS);
      }
    }

    throw lastError;
  }

  private async startChrome(): Promise<void> {
    const executable = resolveChrome(undefined, process.env, process.platform);

    this.browser = await launch({
      executablePath: executable,
      headless: true,
      args: CHROME_ARGS,
      defaultViewport: { width: 800, height: 600 },
    });

    logger.warn('[BrowserSystem.load]', `using chrome fallback at ${executable} (no stealth)`);
  }

  private async stopObscura(): Promise<void> {
    try {
      this.browser?.disconnect();
    } catch (err) {
      logger.warn('[BrowserSystem.drop]', 'disconnect failed:', err);
    }
    this.browser = undefined;

    const child = this.child;
    this.child = undefined;

    if (child && child.exitCode === null && child.signalCode === null) {
      try {
        child.kill('SIGTERM');
      } catch (err) {
        logger.warn('[BrowserSystem.drop]', 'obscura sigterm failed:', err);
      }

      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch (err) {
            logger.warn('[BrowserSystem.drop]', 'obscura sigkill failed:', err);
          }
          resolve();
        }, constants.BROWSER_KILL_TIMEOUT_MS);

        child.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });

        if (child.exitCode !== null || child.signalCode !== null) {
          clearTimeout(timer);
          resolve();
        }
      });
    }

    if (this.readyDir) {
      try {
        rmSync(this.readyDir, { recursive: true, force: true });
      } catch (err) {
        logger.warn('[BrowserSystem.drop]', 'failed to remove ready dir:', err);
      }
    }

    this.readyDir = undefined;
    this.readyFile = undefined;
    this.stderrTail = [];
    this.startupError = undefined;
  }

  private async closeChrome(): Promise<void> {
    if (!this.browser) return;

    try {
      await this.browser.close();
      logger.debug('[BrowserSystem.drop]', 'chrome closed');
    } catch (err) {
      logger.warn('[BrowserSystem.drop]', 'chrome close failed:', err);
    }
    this.browser = undefined;
  }

  public async drop(): Promise<void> {
    logger.debug('[BrowserSystem.drop]');

    if (this.mode === 'obscura') {
      await this.stopObscura();
    } else if (this.mode === 'chrome') {
      await this.closeChrome();
    } else {
      logger.debug('[BrowserSystem.drop]', 'already closed');
    }

    this.mode = 'none';
  }

  public get browserMode(): BrowserMode {
    return this.mode;
  }

  // health check used by execMonitor; a live cdp connection answers version()
  public async ping(): Promise<boolean> {
    if (!this.browser) return false;

    try {
      await withTimeout(
        this.browser.version(),
        constants.BROWSER_PING_TIMEOUT_MS,
        `browser ping timed out after ${constants.BROWSER_PING_TIMEOUT_MS}ms`,
      );
      return true;
    } catch (err) {
      logger.debug('[BrowserSystem.ping]', 'failed:', err);
      return false;
    }
  }

  public async newPage(onRequest?: (request: HTTPRequest) => void): Promise<Page> {
    logger.debug('[BrowserSystem.newPage]');

    if (!this.browser) {
      throw new Error('[BrowserSystem.newPage] ERROR - browser unavailable (obscura/chrome not loaded)');
    }

    const page = await withTimeout(
      this.browser.newPage(),
      constants.BROWSER_PAGE_TIMEOUT_MS,
      `browser newPage timed out after ${constants.BROWSER_PAGE_TIMEOUT_MS}ms (connection may be stale)`,
    );

    await page.setViewport({ width: 800, height: 600 });
    await page.setExtraHTTPHeaders({ 'Accept-Language': 'en-US,en;q=0.9' });
    await page.setBypassCSP(true);

    // obscura manages its own chrome/145 profile and userAgentData; overriding
    // the user agent would make those values inconsistent
    if (this.mode === 'chrome') {
      await page.setUserAgent(CHROME_UA);
    }

    // Note: do not call setJavaScriptEnabled(). Obscura v0.2.6 does not
    // implement Emulation.setScriptExecutionDisabled; JS is enabled by default.

    if (!onRequest) {
      onRequest = (request: HTTPRequest) => {
        const blocked = ['image', 'stylesheet', 'script', 'font', 'media', 'xhr', 'manifest', 'other'];
        if (blocked.includes(request.resourceType())) {
          return request.abort();
        }
        logger.debug('[BrowserSystem.newPage]', 'allowing', request.resourceType(), request.url());
        return request.continue();
      };
    }

    await page.setRequestInterception(true);
    page.on('request', onRequest);

    return page;
  }
}
