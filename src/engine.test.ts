import { test, expect } from 'bun:test';
import { mkdtempSync, rmSync, existsSync, writeFileSync, utimesSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import Engine from './engine.js';
import { Mcp } from './mcp.js';
import { Logger } from './logger.js';
import { Chat, Config, Task } from './types.js';
import { Agent } from './agent.js';
import * as constants from './constants.js';
import BrowserSystem from './systems/browser.js';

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

// browser stubs: `ping` decides the health check, `drop` avoids spawning anything
class DeadBrowser extends BrowserSystem {
  public dropped = false;

  constructor(engine: Engine, private readonly state: 'none' | 'obscura' | 'chrome') {
    super(engine);
  }

  public override get browserMode(): 'none' | 'obscura' | 'chrome' {
    return this.state;
  }

  public override async ping(): Promise<boolean> {
    return false;
  }

  public override async drop(): Promise<void> {
    this.dropped = true;
  }
}

class AliveBrowser extends BrowserSystem {
  constructor(engine: Engine, private readonly state: 'none' | 'obscura' | 'chrome') {
    super(engine);
  }

  public override get browserMode(): 'none' | 'obscura' | 'chrome' {
    return this.state;
  }

  public override async ping(): Promise<boolean> {
    return true;
  }
}

test('loadTasks propagates continuous from config', async () => {
  const engine = buildEngine();
  engine.agents['marvin'] = new Agent(engine, {
    id: 'marvin',
    enabled: true,
    identity: '',
    channels: {},
    model: {} as never,
  });
  engine.config.tasks = {
    'cont-on': { enabled: true, agent: 'marvin', schedule: 60, input: 'x', continuous: true },
    'cont-absent': { enabled: true, agent: 'marvin', schedule: 60, input: 'x' },
    'cont-off': { enabled: true, agent: 'marvin', schedule: 60, input: 'x', continuous: false },
  };

  await engine.loadTasks();

  expect(engine.tasks['cont-on']!.continuous).toBe(true);
  expect(engine.tasks['cont-absent']!.continuous).toBe(false);
  expect(engine.tasks['cont-off']!.continuous).toBe(false);
  rmSync(engine.work, { recursive: true, force: true });
});

test('execTask reuses a stable chat id only for continuous tasks', async () => {
  const engine = buildEngine();
  engine.state = 'exec';
  const agent = new Agent(engine, {
    id: 'marvin',
    enabled: true,
    identity: '',
    channels: {},
    model: {} as never,
  });
  engine.agents['marvin'] = agent;

  const calls: Array<[string | undefined, string, boolean | undefined]> = [];
  agent.sendChat = async (chatId, message, memorize) => {
    calls.push([chatId, message, memorize]);
    return { content: 'ok', steps: 1, usage: 0 };
  };

  engine.tasks['cont'] = {
    id: 'cont',
    enabled: true,
    type: 'task',
    agent,
    schedule: 60_000,
    timeout: null,
    input: 'do it',
    continuous: true,
  };
  engine.tasks['stateless'] = {
    id: 'stateless',
    enabled: true,
    type: 'task',
    agent,
    schedule: 60_000,
    timeout: null,
    input: 'do it',
  };

  await engine.execTask('cont');
  await engine.execTask('stateless');

  expect(calls).toEqual([
    ['task-marvin-cont', 'do it', false],
    [undefined, 'do it', false],
  ]);

  clearTimeout(engine.tasks['cont']!.timeout!);
  clearTimeout(engine.tasks['stateless']!.timeout!);
  rmSync(engine.work, { recursive: true, force: true });
});

test('execSweep keeps enabled continuous task chats and removes the rest', async () => {
  const engine = buildEngine();
  engine.state = 'exec';
  const agent = new Agent(engine, {
    id: 'marvin',
    enabled: true,
    identity: '',
    channels: {},
    model: {} as never,
  });
  engine.agents['marvin'] = agent;

  engine.tasks['sweep'] = {
    id: 'sweep',
    enabled: true,
    type: 'sweep',
    agent,
    schedule: 1000,
    timeout: null,
  } as Task;
  engine.tasks['cont'] = {
    id: 'cont',
    enabled: true,
    type: 'task',
    agent,
    schedule: 60_000,
    timeout: null,
    input: 'x',
    continuous: true,
  };
  engine.tasks['off'] = {
    id: 'off',
    enabled: false,
    type: 'task',
    agent,
    schedule: 60_000,
    timeout: null,
    input: 'x',
    continuous: true,
  };

  const old = Date.now() - constants.CHAT_TTL_MS - 1000;
  const continuous = chatWith([{ role: 'user', content: 'keep' }]);
  agent.saveChat('task-marvin-cont', continuous);
  continuous.updated = old;

  const disabled = chatWith([{ role: 'user', content: 'disabled' }]);
  agent.saveChat('task-marvin-off', disabled);
  disabled.updated = old;

  const stateless = chatWith([{ role: 'user', content: 'stateless' }]);
  agent.saveChat('random-chat', stateless);
  stateless.updated = old;

  // disk-only chat left by a task that no longer exists
  const gone = join(engine.work, 'chats', 'task-marvin-gone.json');
  writeFileSync(gone, JSON.stringify(chatWith([{ role: 'user', content: 'gone' }])));
  utimesSync(gone, new Date(old), new Date(old));

  await engine.execSweep('sweep');

  expect(agent.cache['task-marvin-cont']).toBeDefined();
  expect(existsSync(join(engine.work, 'chats', 'task-marvin-cont.json'))).toBe(true);
  expect(agent.cache['task-marvin-off']).toBeUndefined();
  expect(agent.cache['random-chat']).toBeUndefined();
  expect(existsSync(gone)).toBe(false);

  clearTimeout(engine.tasks['sweep']!.timeout!);
  rmSync(engine.work, { recursive: true, force: true });
});

test('execMonitor drops and reloads a browser whose ping fails', async () => {
  const engine = buildEngine();
  engine.state = 'exec';
  engine.tasks['monitor'] = {
    id: 'monitor',
    enabled: true,
    type: 'monitor',
    schedule: 60 * 60 * 1000,
    timeout: null,
  };

  const browser = new DeadBrowser(engine, 'obscura');
  engine.systems['browser'] = browser;

  const reloaded: string[] = [];
  engine.loadSystems = async () => { reloaded.push('systems'); };

  await engine.execMonitor('monitor');

  // the stale system was dropped and removed before a full reload
  expect(browser.dropped).toBe(true);
  expect(engine.systems['browser']).toBeUndefined();
  expect(reloaded).toEqual(['systems']);

  const task = engine.tasks['monitor']!;
  expect(task.timeout).not.toBeNull();
  clearTimeout(task.timeout!);
  rmSync(engine.work, { recursive: true, force: true });
});

test('execMonitor leaves a healthy browser loaded', async () => {
  const engine = buildEngine();
  engine.state = 'exec';
  engine.tasks['monitor'] = {
    id: 'monitor',
    enabled: true,
    type: 'monitor',
    schedule: 60 * 60 * 1000,
    timeout: null,
  };

  const browser = new AliveBrowser(engine, 'chrome');
  engine.systems['browser'] = browser;

  const reloaded: string[] = [];
  engine.loadSystems = async () => { reloaded.push('systems'); };

  await engine.execMonitor('monitor');

  expect(engine.systems['browser']).toBe(browser);
  expect(reloaded).toEqual([]);

  const task = engine.tasks['monitor']!;
  expect(task.timeout).not.toBeNull();
  clearTimeout(task.timeout!);
  rmSync(engine.work, { recursive: true, force: true });
});

test('execMonitor does not reload a browser that never loaded', async () => {
  const engine = buildEngine();
  engine.state = 'exec';
  engine.tasks['monitor'] = {
    id: 'monitor',
    enabled: true,
    type: 'monitor',
    schedule: 60 * 60 * 1000,
    timeout: null,
  };

  const browser = new DeadBrowser(engine, 'none');
  engine.systems['browser'] = browser;

  const reloaded: string[] = [];
  engine.loadSystems = async () => { reloaded.push('systems'); };

  await engine.execMonitor('monitor');

  expect(browser.dropped).toBe(false);
  expect(engine.systems['browser']).toBe(browser);
  expect(reloaded).toEqual([]);

  const task = engine.tasks['monitor']!;
  expect(task.timeout).not.toBeNull();
  clearTimeout(task.timeout!);
  rmSync(engine.work, { recursive: true, force: true });
});
