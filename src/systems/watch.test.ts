import { test, expect } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import Engine from '../engine.js';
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

test('watch handleChange reloads the engine', () => {
  const engine = buildEngine();
  const counter = countReloads(engine);
  const system = new WatchSystem(engine);

  system.handleChange('marvin.json');

  expect(counter.reloads).toBe(1);
});

test('watch load starts a watcher and drop clears it', async () => {
  const engine = buildEngine();
  writeFileSync(join(engine.work, 'marvin.json'), '{}');
  countReloads(engine);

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
  const counter = countReloads(engine);

  const system = new WatchSystem(engine);
  await system.load();

  try {
    // let the watcher settle before the change
    await new Promise((resolve) => setTimeout(resolve, 50));
    writeFileSync(join(engine.work, 'marvin.json'), '{"settings":{}}');

    const start = Date.now();
    while (counter.reloads === 0 && Date.now() - start < 3000) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }

    expect(counter.reloads).toBeGreaterThan(0);
  } finally {
    await system.drop();
    rmSync(engine.work, { recursive: true, force: true });
  }
});

test('watch handleError does not reload the engine', () => {
  const engine = buildEngine();
  const counter = countReloads(engine);
  const system = new WatchSystem(engine);

  system.handleError(new Error('watch failed'));

  expect(counter.reloads).toBe(0);
});
