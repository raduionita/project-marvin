import { test, expect } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import {
  buildServeArgs,
  parseReadyFile,
  readyFileToWs,
  resolveChrome,
  resolveObscura,
} from './browser.js';

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'marvin-browser-test-'));
}

test('buildServeArgs configures obscura for a private ephemeral CDP server', () => {
  expect(buildServeArgs('/tmp/ready.json', true)).toEqual([
    'serve',
    '--host', '127.0.0.1',
    '--port', '0',
    '--ready-file', '/tmp/ready.json',
    '--workers', '1',
    '--stealth',
    '--allow-private-network',
  ]);
});

test('buildServeArgs omits stealth when disabled', () => {
  const args = buildServeArgs('/tmp/ready.json', false);
  expect(args).not.toContain('--stealth');
  expect(args).toContain('--allow-private-network');
  expect(args).not.toContain('--storage-dir');
});

test('parseReadyFile reads the endpoint written by obscura', () => {
  expect(parseReadyFile('{"host":"127.0.0.1","port":9222,"websocket_path":"/devtools/browser"}'))
    .toEqual({ host: '127.0.0.1', port: 9222, websocketPath: '/devtools/browser' });
});

test('parseReadyFile defaults the websocket path and normalizes it', () => {
  expect(parseReadyFile('{"host":"127.0.0.1","port":9222}'))
    .toEqual({ host: '127.0.0.1', port: 9222, websocketPath: '/devtools/browser' });
  expect(parseReadyFile('{"host":"127.0.0.1","port":9222,"websocket_path":"devtools/browser"}').websocketPath)
    .toBe('/devtools/browser');
});

test('parseReadyFile rejects incomplete ready files', () => {
  expect(() => parseReadyFile('{}')).toThrow('missing host');
  expect(() => parseReadyFile('{"host":"127.0.0.1","port":0}')).toThrow('invalid port');
  expect(() => parseReadyFile('not json')).toThrow();
});

test('readyFileToWs builds a websocket URL for IPv4 and IPv6 hosts', () => {
  expect(readyFileToWs({ host: '127.0.0.1', port: 9222, websocketPath: '/devtools/browser' }))
    .toBe('ws://127.0.0.1:9222/devtools/browser');
  expect(readyFileToWs({ host: '::1', port: 9222, websocketPath: '/devtools/browser' }))
    .toBe('ws://[::1]:9222/devtools/browser');
  expect(readyFileToWs({ host: '[::1]', port: 9222, websocketPath: '/devtools/browser' }))
    .toBe('ws://[::1]:9222/devtools/browser');
});

test('resolveObscura prefers an explicit path', () => {
  const dir = tempDir();
  try {
    const bin = join(dir, 'obscura');
    writeFileSync(bin, '');
    expect(resolveObscura(bin, join(dir, 'root'), {}, 'linux')).toBe(bin);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveObscura finds the vendored binary under the install root', () => {
  const dir = tempDir();
  try {
    const vendor = join(dir, 'vendor', 'obscura');
    mkdirSync(vendor, { recursive: true });
    const bin = join(vendor, 'obscura');
    writeFileSync(bin, '');
    expect(resolveObscura(undefined, dir, {}, 'linux')).toBe(bin);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveObscura uses OBSCURA_PATH and PATH candidates', () => {
  const dir = tempDir();
  try {
    const explicit = join(dir, 'custom-obscura');
    const onPathDir = join(dir, 'bin');
    const onPath = join(onPathDir, 'obscura');
    mkdirSync(onPathDir, { recursive: true });
    writeFileSync(explicit, '');
    writeFileSync(onPath, '');

    expect(resolveObscura(undefined, '', { OBSCURA_PATH: explicit }, 'linux')).toBe(explicit);
    expect(resolveObscura(undefined, '', { PATH: onPathDir }, 'linux')).toBe(onPath);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveObscura throws when no binary is available', () => {
  expect(() => resolveObscura(undefined, '', {}, 'linux')).toThrow('obscura binary not found');
});

test('resolveChrome prefers explicit, CHROME_PATH, and PATH candidates', () => {
  const dir = tempDir();
  try {
    const explicit = join(dir, 'chrome');
    const fromEnv = join(dir, 'chrome-env');
    const onPathDir = join(dir, 'bin');
    const onPath = join(onPathDir, 'google-chrome');
    mkdirSync(onPathDir, { recursive: true });
    writeFileSync(explicit, '');
    writeFileSync(fromEnv, '');
    writeFileSync(onPath, '');

    expect(resolveChrome(explicit, {}, 'linux')).toBe(explicit);
    expect(resolveChrome(undefined, { CHROME_PATH: fromEnv }, 'linux')).toBe(fromEnv);
    expect(resolveChrome(undefined, { PATH: onPathDir }, 'linux')).toBe(onPath);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveChrome throws when no binary is available', () => {
  expect(() => resolveChrome(undefined, {}, 'win32')).toThrow('chrome binary not found');
});
