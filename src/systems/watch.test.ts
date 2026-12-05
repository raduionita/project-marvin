import { test, expect } from 'bun:test';
import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import Engine from '../engine.js';
import * as constants from '../constants.js';
import WatchSystem from './watch.js';

function buildEngine(): Engine {
  const engine = new Engine();
  engine.work = mkdtempSync(join(tmpdir(), 'marvin-watch-'));
  return engine;
}

function countReloads(engine: Engine): { reloads: number } {
  const counter = { reloads: 0 };
  engine.execReload = async () => {
    counter.reloads++;
  };
  return counter;
}

function countRequests(engine: Engine): { requests: number } {
  const counter = { requests: 0 };
  engine.requestReload = () => {
    counter.requests++;
  };
  return counter;
}

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

test('watch handleChange asks the engine for a reload', () => {
  const engine = buildEngine();
  const counter = countRequests(engine);
  const system = new WatchSystem(engine);

  system.handleChange('marvin.json');

  expect(counter.requests).toBe(1);
});

test('requestReload debounces a burst into one execReload', async () => {
  const engine = buildEngine();
  engine.state = 'exec';
  const counter = countReloads(engine);

  engine.requestReload();
  engine.requestReload();
  engine.requestReload();

  expect(counter.reloads).toBe(0);
  await wait(constants.WATCH_DEBOUNCE_MS + 100);
  expect(counter.reloads).toBe(1);
});

test('requestReload never runs two reloads at once', async () => {
  const engine = buildEngine();
  engine.state = 'exec';

  let inFlight = 0;
  let max = 0;
  let done = 0;
  engine.execReload = async () => {
    inFlight++;
    max = Math.max(max, inFlight);
    await wait(400);
    inFlight--;
    done++;
  };

  engine.requestReload();
  await wait(constants.WATCH_DEBOUNCE_MS + 50);
  // the first reload is in flight; this one is queued, not run concurrently
  engine.requestReload();
  await wait(constants.WATCH_DEBOUNCE_MS + 1100);

  expect(max).toBe(1);
  expect(done).toBe(2);
});

test('watch load starts a watcher and drop clears it', async () => {
  const engine = buildEngine();
  writeFileSync(join(engine.work, 'marvin.json'), '{}');
  countRequests(engine);

  const system = new WatchSystem(engine);
  await system.load();
  expect(system.watchers.length).toBe(1);

  await system.drop();
  expect(system.watchers.length).toBe(0);

  rmSync(engine.work, { recursive: true, force: true });
});

test('watch reloads when marvin.json changes on disk', async () => {
  const engine = buildEngine();
  writeFileSync(join(engine.work, 'marvin.json'), '{}');
  const counter = countRequests(engine);

  const system = new WatchSystem(engine);
  await system.load();

  try {
    // let the watcher settle before the change
    await wait(50);
    writeFileSync(join(engine.work, 'marvin.json'), '{"settings":{}}');

    const start = Date.now();
    while (counter.requests === 0 && Date.now() - start < 3000) {
      await wait(25);
    }

    expect(counter.requests).toBeGreaterThan(0);
  } finally {
    await system.drop();
    rmSync(engine.work, { recursive: true, force: true });
  }
});

test('watch reloads when marvin.json is replaced (atomic save)', async () => {
  const engine = buildEngine();
  const file = join(engine.work, 'marvin.json');
  writeFileSync(file, '{}');
  const counter = countRequests(engine);

  const system = new WatchSystem(engine);
  await system.load();

  try {
    await wait(50);
    // editors save by writing a temp file and renaming it over the target
    const tmp = join(engine.work, '.marvin.json.tmp');
    writeFileSync(tmp, '{"settings":{}}');
    renameSync(tmp, file);

    const start = Date.now();
    while (counter.requests === 0 && Date.now() - start < 3000) {
      await wait(25);
    }

    expect(counter.requests).toBeGreaterThan(0);
  } finally {
    await system.drop();
    rmSync(engine.work, { recursive: true, force: true });
  }
});

test('watch handleError does not reload the engine', () => {
  const engine = buildEngine();
  const counter = countRequests(engine);
  const system = new WatchSystem(engine);

  system.handleError(new Error('watch failed'));

  expect(counter.requests).toBe(0);
});

test('watch ping reports whether any watcher is alive', async () => {
  const engine = buildEngine();
  writeFileSync(join(engine.work, 'marvin.json'), '{}');
  countRequests(engine);

  const system = new WatchSystem(engine);
  expect(system.ping()).toBe(false);

  await system.load();
  try {
    expect(system.ping()).toBe(true);
  } finally {
    await system.drop();
    rmSync(engine.work, { recursive: true, force: true });
  }

  expect(system.ping()).toBe(false);
});
