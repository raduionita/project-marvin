import { test, expect } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import {
  acquireUpdateLock,
  buildApplyScript,
  compareVersions,
  isNewer,
  parseRelease,
  readUpdateState,
  releaseUpdateLock,
  writeUpdateState,
  Release,
} from './update.js';
import UpdateCommand from './update.js';
import { readVersion } from '../helpers/index.js';
import Engine from '../engine.js';
import { Config } from '../types.js';
import * as constants from '../constants.js';

function work(): string {
  return mkdtempSync(join(tmpdir(), 'marvin-updater-'));
}

function buildEngine(root = constants.INSTALL_DIR): Engine {
  const engine = new Engine();
  engine.state = 'load';
  engine.work = work();
  engine.root = root;
  engine.config = {
    settings: { name: 'marvin', host: '127.0.0.1', port: 7331, logLevel: 'info', apiToken: 'changeme' },
    channels: {},
    models: {},
    agents: {},
    tasks: {},
    mcps: {},
  } as Config;
  return engine;
}

function releaseResponse(version: string) {
  return {
    ok: true,
    status: 200,
    statusText: 'OK',
    json: async () => ({
      tag_name: `v${version}`,
      tarball_url: `https://example.test/tarball/${version}`,
      html_url: `https://example.test/releases/${version}`,
    }),
  };
}

test('compareVersions orders dotted versions numerically', () => {
  expect(compareVersions('1.0.0', '1.0.0')).toBe(0);
  expect(compareVersions('1.0.1', '1.0.0')).toBe(1);
  expect(compareVersions('1.9.9', '1.10.0')).toBe(-1);
  expect(compareVersions('2.0.0', '1.99.99')).toBe(1);
  expect(compareVersions('v1.2.3', '1.2.3')).toBe(0);
});

test('isNewer only accepts strictly newer releases', () => {
  expect(isNewer('1.0.1', '1.0.0')).toBe(true);
  expect(isNewer('1.0.0', '1.0.0')).toBe(false);
  expect(isNewer('0.9.40', '1.0.0')).toBe(false);
});

test('parseRelease normalizes the GitHub payload', () => {
  const release = parseRelease({
    tag_name: 'v1.2.3',
    tarball_url: 'https://api.github.com/repos/o/r/tarball/v1.2.3',
    html_url: 'https://github.com/o/r/releases/tag/v1.2.3',
  });

  expect(release).toEqual({
    tag: 'v1.2.3',
    version: '1.2.3',
    tarballUrl: 'https://api.github.com/repos/o/r/tarball/v1.2.3',
    htmlUrl: 'https://github.com/o/r/releases/tag/v1.2.3',
  });

  expect(parseRelease({})).toBeUndefined();
  expect(parseRelease(null)).toBeUndefined();
  expect(parseRelease({ tag_name: 'v1.0.0' })).toBeUndefined();
});

test('parseRelease prefers the uploaded release archive over the source tarball', () => {
  const release = parseRelease({
    tag_name: 'v1.2.4',
    tarball_url: 'https://api.github.com/repos/o/r/tarball/v1.2.4',
    assets: [
      { name: 'notes.txt', browser_download_url: 'https://example.test/notes.txt' },
      { name: 'marvin-1.2.4.tar.gz', browser_download_url: 'https://example.test/marvin-1.2.4.tar.gz' },
    ],
  });

  // the asset name is built from the normalized version, without the tag's "v"
  expect(release?.tarballUrl).toBe('https://example.test/marvin-1.2.4.tar.gz');
});

test('parseRelease falls back to the source tarball when the asset is missing', () => {
  const release = parseRelease({
    tag_name: '1.2.3',
    tarball_url: 'https://api.github.com/repos/o/r/tarball/1.2.3',
    assets: [
      { name: 'marvin-9.9.9.tar.gz', browser_download_url: 'https://example.test/wrong.tar.gz' },
      { name: 'marvin-1.2.3.tar.gz' },
    ],
  });

  expect(release?.tarballUrl).toBe('https://api.github.com/repos/o/r/tarball/1.2.3');
});

test('readVersion reads the checkout package.json', () => {
  const root = work();
  try {
    writeFileSync(join(root, 'package.json'), JSON.stringify({ version: '1.4.2' }));
    expect(readVersion(root)).toBe('1.4.2');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('update state and lock are persisted in the workspace', () => {
  const dir = work();
  try {
    expect(readUpdateState(dir)).toEqual({});
    writeUpdateState(dir, { notified: '1.2.3', checked: 42 });
    expect(readUpdateState(dir)).toEqual({ notified: '1.2.3', checked: 42 });

    expect(acquireUpdateLock(dir)).toBe(true);
    // a second updater is refused while the lock exists
    expect(acquireUpdateLock(dir)).toBe(false);
    releaseUpdateLock(dir);
    expect(acquireUpdateLock(dir)).toBe(true);
    releaseUpdateLock(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('apply script stops the service, swaps atomically, and rolls back', () => {
  const script = buildApplyScript({
    root: '/home/u/.local/share/marvin',
    work: '/home/u/.marvin',
    archive: '/home/u/.marvin/tmp/update-1.2.3.tar.gz',
    version: '1.2.3',
    bun: '/home/u/.bun/bin/bun',
    port: 7331,
  });

  expect(script).toContain("ROOT='/home/u/.local/share/marvin'");
  expect(script).toContain('systemctl --user stop marvin');
  expect(script).toContain('mv "$ROOT" "$BACKUP"');
  expect(script).toContain('tar -xzf "$ARCHIVE" -C "$ROOT" --strip-components=1');
  // vendor/ (obscura) is not in the release archive and must survive updates
  expect(script).toContain('cp -a "$BACKUP/vendor/." "$ROOT/vendor/"');
  expect(script.indexOf('cp -a "$BACKUP/vendor/."') < script.indexOf('"$BUN" install --frozen-lockfile')).toBe(true);
  expect(script).toContain('"$BUN" install --frozen-lockfile');
  expect(script).toContain('http://127.0.0.1:$PORT/_health');
  expect(script).toContain('rm -rf "$BACKUP" "$ARCHIVE"');
  expect(script).toContain(': > "$WORK/logs/marvin.log"');
  expect(script).toContain('rollback()');
  expect(script).toContain('mv "$BACKUP" "$ROOT"');
});

test('apply script quotes values with single quotes safely', () => {
  const script = buildApplyScript({
    root: "/home/o'brien/marvin",
    work: '/home/u/.marvin',
    archive: '/tmp/a.tar.gz',
    version: '1.0.0',
    bun: '/bin/bun',
    port: 7331,
  });

  expect(script).toContain("ROOT='/home/o'\\''brien/marvin'");
});

test('apply script writes into the workspace tmp folder', () => {
  const dir = work();
  try {
    const script = buildApplyScript({
      root: '/r', work: dir, archive: '/a', version: '1.0.0', bun: '/b', port: 1,
    });
    expect(script).toContain(`WORK='${dir}'`);
    mkdirSync(join(dir, 'tmp'), { recursive: true });
    expect(script.length).toBeGreaterThan(100);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('auto check notifies once about a release on a source checkout', async () => {
  const root = work();
  const engine = buildEngine(root);
  writeFileSync(join(root, 'package.json'), JSON.stringify({ version: '1.0.0' }));

  const messages: string[] = [];
  engine.channels['test'] = {
    notify: async (text: string) => {
      messages.push(text);
      return true;
    },
  } as never;

  const original = globalThis.fetch;
  globalThis.fetch = (async () => releaseResponse('1.0.1')) as never;

  try {
    await new UpdateCommand(engine, ['auto']).exec();
    expect(messages.length).toBe(1);
    expect(messages[0]).toContain('1.0.1');
    expect(messages[0]).toContain('source checkout');

    // the same version is not announced again
    await new UpdateCommand(engine, ['auto']).exec();
    expect(messages.length).toBe(1);
  } finally {
    globalThis.fetch = original;
    rmSync(root, { recursive: true, force: true });
    rmSync(engine.work, { recursive: true, force: true });
  }
});

test('auto check notifies when automatic installs are disabled', async () => {
  const engine = buildEngine();
  engine.config.settings.autoUpdate = false;

  const messages: string[] = [];
  engine.channels['test'] = {
    notify: async (text: string) => {
      messages.push(text);
      return true;
    },
  } as never;

  const original = globalThis.fetch;
  globalThis.fetch = (async () => releaseResponse('99.0.0')) as never;

  try {
    await new UpdateCommand(engine, ['auto']).exec();
    expect(messages.length).toBe(1);
    expect(messages[0]).toContain('autoUpdate');
  } finally {
    globalThis.fetch = original;
    rmSync(engine.work, { recursive: true, force: true });
  }
});

test('auto check skips the download while another update holds the lock', async () => {
  const engine = buildEngine();
  const messages: string[] = [];
  engine.channels['test'] = {
    notify: async (text: string) => {
      messages.push(text);
      return true;
    },
  } as never;
  expect(acquireUpdateLock(engine.work)).toBe(true);

  const original = globalThis.fetch;
  globalThis.fetch = (async () => releaseResponse('99.0.0')) as never;

  try {
    await new UpdateCommand(engine, ['auto']).exec();
    expect(messages).toEqual([]);
    expect(readUpdateState(engine.work).notified).toBeUndefined();
  } finally {
    globalThis.fetch = original;
    releaseUpdateLock(engine.work);
    rmSync(engine.work, { recursive: true, force: true });
  }
});

test('auto check starts the apply script and announces the install', async () => {
  class TestUpdateCommand extends UpdateCommand {
    applied: Release[] = [];

    protected override async startApply(release: Release): Promise<void> {
      this.applied.push(release);
    }
  }

  const engine = buildEngine();
  const messages: string[] = [];
  engine.channels['test'] = {
    notify: async (text: string) => {
      messages.push(text);
      return true;
    },
  } as never;

  const original = globalThis.fetch;
  globalThis.fetch = (async () => releaseResponse('99.0.0')) as never;

  try {
    const cmd = new TestUpdateCommand(engine, ['auto']);
    await cmd.exec();
    expect(cmd.applied.map(release => release.version)).toEqual(['99.0.0']);
    expect(messages.some(text => text.includes('installing'))).toBe(true);
    expect(readUpdateState(engine.work).notified).toBe('99.0.0');
  } finally {
    globalThis.fetch = original;
    releaseUpdateLock(engine.work);
    rmSync(engine.work, { recursive: true, force: true });
  }
});
