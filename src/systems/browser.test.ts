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

test('buildServeArgs configures obscura for a local ephemeral CDP server', () => {
  expect(buildServeArgs('/tmp/ready.json', true)).toEqual([
    'serve',
    '--host', '127.0.0.1',
    '--port', '0',
    '--ready-file', '/tmp/ready.json',
    '--workers', '1',
    '--stealth',
  ]);
});

test('buildServeArgs omits stealth when disabled and keeps the SSRF guard', () => {
  const args = buildServeArgs('/tmp/ready.json', false);
  expect(args).not.toContain('--stealth');
  expect(args).not.toContain('--allow-private-network');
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

test('resolveObscura finds the vendored binary under the install root', () => {
  const dir = tempDir();
  try {
    const vendor = join(dir, 'vendor', 'obscura');
    mkdirSync(vendor, { recursive: true });
    const bin = join(vendor, 'obscura');
    writeFileSync(bin, '');
    expect(resolveObscura(dir, 'linux')).toBe(bin);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveObscura ignores binaries outside the install root', () => {
  const dir = tempDir();
  try {
    const onPathDir = join(dir, 'bin');
    const onPath = join(onPathDir, 'obscura');
    mkdirSync(onPathDir, { recursive: true });
    writeFileSync(onPath, '');

    // no env/PATH lookup: obscura only lives inside marvin's install dir
    expect(() => resolveObscura(join(dir, 'empty-root'), 'linux')).toThrow('obscura binary not found');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveObscura uses the .exe suffix on windows', () => {
  const dir = tempDir();
  try {
    const vendor = join(dir, 'vendor', 'obscura');
    mkdirSync(vendor, { recursive: true });
    const bin = join(vendor, 'obscura.exe');
    writeFileSync(bin, '');
    expect(resolveObscura(dir, 'win32')).toBe(bin);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveObscura throws when no binary is available', () => {
  expect(() => resolveObscura('', 'linux')).toThrow('obscura binary not found');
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
