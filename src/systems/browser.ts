import { existsSync, statSync } from 'fs';
import { delimiter, join } from 'path';

import puppeteer from 'puppeteer-core';
import { addExtra } from 'puppeteer-extra';
import StealthPlugin from 'puppeteer-extra-plugin-stealth';
import type { Browser, HTTPRequest, Page } from 'puppeteer-core';

import { System } from '../types.js';
import * as constants from '../constants.js';
import logger from '../logger.js';

type BrowserMode = 'none' | 'chromium';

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

// puppeteer-extra patches puppeteer-core with the stealth plugin; register it
// once at module scope so every launch uses the patched runtime
const stealthPuppeteer = addExtra(puppeteer);
stealthPuppeteer.use(StealthPlugin());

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

  throw new Error('chrome binary not found (set CHROME_PATH or install Chrome/Chromium)');
}

export default class BrowserSystem extends System {
  private browser: Browser | undefined;
  private mode: BrowserMode = 'none';

  public async load(): Promise<void> {
    logger.debug('[BrowserSystem.load]');

    try {
      const executable = resolveChrome(undefined, process.env, process.platform);
      logger.debug('[BrowserSystem.load]', `launching ${executable}`);

      this.browser = await stealthPuppeteer.launch({
        executablePath: executable,
        headless: true,
        args: CHROME_ARGS,
        defaultViewport: { width: 800, height: 600 },
        timeout: constants.BROWSER_LAUNCH_TIMEOUT_MS,
      });
      this.mode = 'chromium';

      logger.info(`chromium started at ${executable} (stealth)`);
    } catch (err) {
      logger.warn('[BrowserSystem.load]', 'browser unavailable; web tools disabled:', err);
      this.browser = undefined;
      this.mode = 'none';
    }
  }

  private async closeBrowser(): Promise<void> {
    if (!this.browser) return;

    try {
      await this.browser.close();
      logger.debug('[BrowserSystem.drop]', 'browser closed');
    } catch (err) {
      logger.warn('[BrowserSystem.drop]', 'browser close failed:', err);
    }
    this.browser = undefined;
  }

  public async drop(): Promise<void> {
    logger.debug('[BrowserSystem.drop]');

    if (this.mode === 'chromium') {
      await this.closeBrowser();
    } else {
      logger.debug('[BrowserSystem.drop]', 'already closed');
    }

    this.mode = 'none';
  }

  public get browserMode(): BrowserMode {
    return this.mode;
  }

  // health check used by execMonitor; a live CDP connection answers version()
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
      throw new Error('[BrowserSystem.newPage] ERROR - browser unavailable (chromium not loaded)');
    }

    const page = await withTimeout(
      this.browser.newPage(),
      constants.BROWSER_PAGE_TIMEOUT_MS,
      `browser newPage timed out after ${constants.BROWSER_PAGE_TIMEOUT_MS}ms (connection may be stale)`,
    );

    await page.setViewport({ width: 800, height: 600 });
    await page.setExtraHTTPHeaders({ 'Accept-Language': 'en-US,en;q=0.9' });
    await page.setBypassCSP(true);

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
