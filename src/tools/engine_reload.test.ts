import { test, expect } from 'bun:test';
import Engine from '../engine.js';
import EngineReloadTool from './engine_reload.js';
import * as constants from '../constants.js';

test('engineReload tool metadata', () => {
  const engine = new Engine();
  const tool = new EngineReloadTool(engine);
  expect(tool.meta.function.name).toBe('engine_reload');
  expect(tool.meta.group).toBe('marvin');
});

test('engineReload schedules a delayed drop+exec and is single-flight', async () => {
  const engine = new Engine();
  let reloads = 0;
  engine.execReload = async () => { reloads++; };

  const tool = new EngineReloadTool(engine);

  const first = await tool.call();
  expect(first.scheduled).toBe(true);
  expect(first.in).toBe(constants.RELOAD_DEFER_MS);

  // nothing happens synchronously (the reply must be delivered first)
  expect(reloads).toBe(0);

  const second = await tool.call();
  expect(second.scheduled).toBe(false);
  expect(second.alreadyPending).toBe(true);

  await new Promise((resolve) => setTimeout(resolve, constants.RELOAD_DEFER_MS + 150));
  expect(reloads).toBe(1);

  // a later call can schedule again
  const third = await tool.call();
  expect(third.scheduled).toBe(true);
  await new Promise((resolve) => setTimeout(resolve, constants.RELOAD_DEFER_MS + 150));
  expect(reloads).toBe(2);
});
