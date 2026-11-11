import { test, expect } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import Engine from './engine.js';
import { Mcp } from './mcp.js';
import { Logger } from './logger.js';
import { Chat, Config, Task } from './types.js';
import { Agent } from './agent.js';
import * as constants from './constants.js';

function buildEngine(): Engine {
  const engine = new Engine();
  engine.state = 'load';
  engine.work = mkdtempSync(join(tmpdir(), 'marvin-engine-'));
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

function chatWith(messages: Chat['messages']): Chat {
  return { id: 'c', thinking: false, messages, call: 'auto', updated: Date.now() };
}

test('execSweep removes chats idle longer than the TTL and reschedules', async () => {
  const engine = buildEngine();
  engine.state = 'exec';
  engine.agents['marvin'] = new Agent(engine, {
    id: 'marvin',
    enabled: true,
    identity: '',
    channels: {},
    model: {} as never,
  });
  engine.tasks['sweep'] = {
    id: 'sweep',
    enabled: true,
    type: 'sweep',
    agent: engine.agents['marvin'],
    schedule: 1000,
    maxSteps: 0,
    timeout: null,
  } as Task;

  const agent = engine.agents['marvin']!;
  const stale = chatWith([{ role: 'user', content: 'old' }]);
  agent.saveChat('stale', stale);
  stale.updated = Date.now() - constants.CHAT_TTL_MS - 1000;

  const fresh = chatWith([{ role: 'user', content: 'new' }]);
  agent.saveChat('fresh', fresh);

  await engine.execSweep('sweep');

  // stale was evicted: loadChat returns a fresh chat (no 'old' message)
  const staleChat = agent.loadChat('stale');
  expect(staleChat.messages.filter(m => m.content === 'old').length).toBe(0);

  // fresh is still cached with its 'new' message
  const freshChat = agent.loadChat('fresh');
  expect(freshChat.messages.some(m => m.content === 'new')).toBe(true);

  // rescheduled for the next run
  const task = engine.tasks['sweep']!;
  expect(task.timeout).not.toBeNull();
  clearTimeout(task.timeout!);
  rmSync(engine.work, { recursive: true, force: true });
});

test('loadModels defaults unknown provider to openai', async () => {
  const engine = buildEngine();
  engine.config.models = {
    'legacy': { enabled: true, provider: 'deepseek', model: 'deepseek-chat' } as never,
  };
  await engine.loadModels();
  expect(engine.models['legacy']?.provider).toBe('openai');
  rmSync(engine.work, { recursive: true, force: true });
});

test('loadModels defaults missing provider to openai', async () => {
  const engine = buildEngine();
  engine.config.models = {
    'mystery': { enabled: true, model: 'gpt-4o-mini' } as never,
  };
  await engine.loadModels();
  expect(engine.models['mystery']?.provider).toBe('openai');
  rmSync(engine.work, { recursive: true, force: true });
});

// mcp stubs: `ping` decides the health check, `drop` avoids spawning anything
class DeadMcp extends Mcp {
  public override async ping(): Promise<boolean> {
    return false;
  }

  public override async drop(): Promise<void> {}
}

class AliveMcp extends Mcp {
  public override async ping(): Promise<boolean> {
    return true;
  }
}

test('execMonitor drops and reloads an mcp whose ping fails', async () => {
  const engine = buildEngine();
  engine.state = 'exec';
  engine.config.mcps = {
    dead: { enabled: true, command: process.execPath, args: [] },
  };
  engine.mcps['dead'] = new DeadMcp(engine, 'dead', engine.config.mcps['dead']!);
  engine.tasks['monitor'] = {
    id: 'monitor',
    enabled: true,
    type: 'monitor',
    schedule: 60 * 60 * 1000,
    timeout: null,
  };

  const reloaded: string[] = [];
  engine.loadMcp = async (id) => { reloaded.push(id); };

  await engine.execMonitor('monitor');

  // the dead connection was dropped, then only that mcp was reloaded
  expect(engine.mcps['dead']).toBeUndefined();
  expect(reloaded).toEqual(['dead']);

  const task = engine.tasks['monitor']!;
  expect(task.timeout).not.toBeNull();
  clearTimeout(task.timeout!);
  rmSync(engine.work, { recursive: true, force: true });
});

test('execMonitor leaves a healthy mcp connected', async () => {
  const engine = buildEngine();
  engine.state = 'exec';
  engine.config.mcps = {
    alive: { enabled: true, command: process.execPath, args: [] },
  };
  const mcp = new AliveMcp(engine, 'alive', engine.config.mcps['alive']!);
  engine.mcps['alive'] = mcp;
  engine.tasks['monitor'] = {
    id: 'monitor',
    enabled: true,
    type: 'monitor',
    schedule: 60 * 60 * 1000,
    timeout: null,
  };

  const reloaded: string[] = [];
  engine.loadMcp = async (id) => { reloaded.push(id); };

  await engine.execMonitor('monitor');

  expect(engine.mcps['alive']).toBe(mcp);
  expect(reloaded).toEqual([]);

  const task = engine.tasks['monitor']!;
  expect(task.timeout).not.toBeNull();
  clearTimeout(task.timeout!);
  rmSync(engine.work, { recursive: true, force: true });
});

test('execMonitor reloads only the mcp that fails its ping', async () => {
  const engine = buildEngine();
  engine.state = 'exec';
  engine.config.mcps = {
    alive: { enabled: true, command: process.execPath, args: [] },
    dead: { enabled: true, command: process.execPath, args: [] },
  };
  engine.mcps['alive'] = new AliveMcp(engine, 'alive', engine.config.mcps['alive']!);
  engine.mcps['dead'] = new DeadMcp(engine, 'dead', engine.config.mcps['dead']!);
  engine.tasks['monitor'] = {
    id: 'monitor',
    enabled: true,
    type: 'monitor',
    schedule: 60 * 60 * 1000,
    timeout: null,
  };

  const reloaded: string[] = [];
  engine.loadMcp = async (id) => { reloaded.push(id); };

  await engine.execMonitor('monitor');

  expect(reloaded).toEqual(['dead']);

  const task = engine.tasks['monitor']!;
  expect(task.timeout).not.toBeNull();
  clearTimeout(task.timeout!);
  rmSync(engine.work, { recursive: true, force: true });
});
