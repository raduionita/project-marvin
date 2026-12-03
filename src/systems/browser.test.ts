import { test, expect } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { resolveChrome } from './browser.js';

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'marvin-browser-test-'));
}

test('resolveChrome prefers explicit paths over environment and PATH', () => {
  const dir = tempDir();
  try {
    const explicit = join(dir, 'chrome');
    const fromChromePath = join(dir, 'chrome-env');
    const fromPuppeteer = join(dir, 'puppeteer-chrome');
    const onPathDir = join(dir, 'bin');
    const onPath = join(onPathDir, 'google-chrome');
    mkdirSync(onPathDir, { recursive: true });
    writeFileSync(explicit, '');
    writeFileSync(fromChromePath, '');
    writeFileSync(fromPuppeteer, '');
    writeFileSync(onPath, '');

    const env = {
      CHROME_PATH: fromChromePath,
      PUPPETEER_EXECUTABLE_PATH: fromPuppeteer,
      PATH: onPathDir,
    };

    expect(resolveChrome(explicit, env, 'linux')).toBe(explicit);
    expect(resolveChrome(undefined, env, 'linux')).toBe(fromChromePath);
    expect(resolveChrome(undefined, { PUPPETEER_EXECUTABLE_PATH: fromPuppeteer, PATH: onPathDir }, 'linux'))
      .toBe(fromPuppeteer);
    expect(resolveChrome(undefined, { PATH: onPathDir }, 'linux')).toBe(onPath);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveChrome checks common chromium binary names on PATH', () => {
  const dir = tempDir();
  try {
    const onPathDir = join(dir, 'bin');
    const chromium = join(onPathDir, 'chromium');
    mkdirSync(onPathDir, { recursive: true });
    writeFileSync(chromium, '');

    expect(resolveChrome(undefined, { PATH: onPathDir }, 'linux')).toBe(chromium);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveChrome uses the .exe suffix on windows', () => {
  const dir = tempDir();
  try {
    const onPathDir = join(dir, 'bin');
    const chrome = join(onPathDir, 'chrome.exe');
    mkdirSync(onPathDir, { recursive: true });
    writeFileSync(chrome, '');

    expect(resolveChrome(undefined, { PATH: onPathDir }, 'win32')).toBe(chrome);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveChrome throws when no binary is available', () => {
  expect(() => resolveChrome(undefined, {}, 'win32')).toThrow('chrome binary not found');
});
