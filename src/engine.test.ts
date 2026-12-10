import { test, expect } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import Engine from './engine.js';
import { formatNotification } from './helpers/index.js';
import { Mcp } from './mcp.js';
import { Logger } from './logger.js';
import { Chat, Config, Message, Plan, PlanRef, RunEvent, Task, Tool, ToolMeta } from './types.js';
import { Agent } from './agent.js';
import * as constants from './constants.js';
import BrowserSystem from './systems/browser.js';
import HttpSystem from './systems/http.js';
import WatchSystem from './systems/watch.js';
import OpenaiModel from './models/openai.js';
import RememberTool from './tools/memory_remember.js';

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

test('each engine gets an independent copy of the default config', () => {
  const one = new Engine();
  const two = new Engine();

  one.config.settings.name = 'changed';

  expect(two.config.settings.name).toBe('marvin');
  expect(constants.DEFAULT_CONFIG.settings.name).toBe('marvin');
});

function chatWith(messages: Chat['messages']): Chat {
  return { id: 'c', title: '', thinking: false, messages, call: 'auto', updated: Date.now() };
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

  constructor(engine: Engine, private readonly state: 'none' | 'chromium') {
    super(engine);
  }

  public override get browserMode(): 'none' | 'chromium' {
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
  constructor(engine: Engine, private readonly state: 'none' | 'chromium') {
    super(engine);
  }

  public override get browserMode(): 'none' | 'chromium' {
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

test('registerTask creates and schedules a task while the engine runs', () => {
  const engine = buildEngine();
  engine.agents['marvin'] = new Agent(engine, {
    id: 'marvin',
    enabled: true,
    identity: '',
    channels: {},
    model: {} as never,
  });
  engine.state = 'exec';

  const task = engine.postTask('fresh', { enabled: true, agent: 'marvin', schedule: 60, input: 'x' });

  expect(task).toBeDefined();
  expect(engine.tasks['fresh']).toBe(task!);
  expect(task!.schedule).toBe(60_000);
  expect(task!.timeout).not.toBeNull();

  clearTimeout(task!.timeout!);
  rmSync(engine.work, { recursive: true, force: true });
});

test('registerTask replaces the previous timer instead of duplicating it', () => {
  const engine = buildEngine();
  engine.agents['marvin'] = new Agent(engine, {
    id: 'marvin',
    enabled: true,
    identity: '',
    channels: {},
    model: {} as never,
  });
  engine.state = 'exec';

  const first = engine.postTask('fresh', { enabled: true, agent: 'marvin', schedule: 60, input: 'x' })!;
  const firstTimer = first.timeout;
  const second = engine.postTask('fresh', { enabled: true, agent: 'marvin', schedule: 60, input: 'x' })!;

  expect(second.timeout).not.toBe(firstTimer);
  expect(Object.keys(engine.tasks).filter(id => id === 'fresh').length).toBe(1);

  clearTimeout(second.timeout!);
  rmSync(engine.work, { recursive: true, force: true });
});

test('registerTask registers without scheduling when the engine is not running', () => {
  const engine = buildEngine();
  engine.agents['marvin'] = new Agent(engine, {
    id: 'marvin',
    enabled: true,
    identity: '',
    channels: {},
    model: {} as never,
  });

  const task = engine.postTask('idle', { enabled: true, agent: 'marvin', schedule: 60, input: 'x' });

  expect(task).toBeDefined();
  expect(engine.tasks['idle']).toBe(task!);
  expect(task!.timeout).toBeNull();
  rmSync(engine.work, { recursive: true, force: true });
});

test('registerTask ignores a task whose agent does not exist', () => {
  const engine = buildEngine();
  engine.state = 'exec';

  const task = engine.postTask('ghost', { enabled: true, agent: 'nope', schedule: 60, input: 'x' });

  expect(task).toBeUndefined();
  expect(engine.tasks['ghost']).toBeUndefined();
  rmSync(engine.work, { recursive: true, force: true });
});

test('execReload re-reads marvin.json before rebuilding', async () => {
  const engine = buildEngine();
  engine.state = 'exec';
  writeFileSync(join(engine.work, 'marvin.json'), JSON.stringify({
    settings: { name: 'marvin', host: '127.0.0.1', port: 7331, logLevel: 'info', apiToken: 'changeme' },
    channels: {},
    models: {},
    agents: {},
    tasks: { fresh: { enabled: true, agent: 'marvin', schedule: 60, input: 'x' } },
    mcps: {},
  }));

  let execCalled = false;
  engine.drop = async () => { engine.state = 'none'; };
  engine.exec = async () => { execCalled = true; };

  await engine.execReload();

  expect(engine.config.tasks['fresh']).toBeDefined();
  expect(execCalled).toBe(true);
  rmSync(engine.work, { recursive: true, force: true });
});

test('execReload keeps the current config when marvin.json is invalid', async () => {
  const engine = buildEngine();
  engine.state = 'exec';
  engine.config.tasks = { keep: { enabled: true, agent: 'marvin', schedule: 60, input: 'x' } };
  writeFileSync(join(engine.work, 'marvin.json'), '{ not json');

  engine.drop = async () => { engine.state = 'none'; };
  engine.exec = async () => {};

  await engine.execReload();

  expect(engine.config.tasks['keep']).toBeDefined();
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
  agent.sendChat = async (chatId, message, memorize, _maxSteps, _runTimeoutMs) => {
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

test('execSweep archives the daemon log and keeps only its last lines', async () => {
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

  const logs = join(engine.work, 'logs');
  mkdirSync(logs, { recursive: true });
  const lines = Array.from({ length: 80 }, (_, i) => `line ${i + 1}`);
  writeFileSync(join(logs, 'marvin.log'), lines.join('\n') + '\n');

  await engine.execSweep('sweep');

  const archives = readdirSync(logs).filter(name => name !== 'marvin.log');
  expect(archives.length).toBe(1);
  expect(readFileSync(join(logs, archives[0]!), 'utf8')).toBe(lines.join('\n') + '\n');

  const live = readFileSync(join(logs, 'marvin.log'), 'utf8').trimEnd().split('\n');
  expect(live.length).toBe(constants.LOG_ARCHIVE_KEEP_LINES);
  expect(live.at(-1)).toBe('line 80');

  clearTimeout(engine.tasks['sweep']!.timeout!);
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

  const browser = new DeadBrowser(engine, 'chromium');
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

  const browser = new AliveBrowser(engine, 'chromium');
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

// http/watch stubs: `ping` decides the health check, `drop` avoids sockets/fds
class DeadHttp extends HttpSystem {
  public dropped = false;

  public override ping(): boolean {
    return false;
  }

  public override async drop(): Promise<void> {
    this.dropped = true;
  }
}

class AliveHttp extends HttpSystem {
  public override ping(): boolean {
    return true;
  }
}

class DeadWatch extends WatchSystem {
  public dropped = false;

  public override ping(): boolean {
    return false;
  }

  public override async drop(): Promise<void> {
    this.dropped = true;
  }
}

class AliveWatch extends WatchSystem {
  public override ping(): boolean {
    return true;
  }
}

test('execMonitor drops and reloads an http system that stopped listening', async () => {
  const engine = buildEngine();
  engine.state = 'exec';
  engine.tasks['monitor'] = {
    id: 'monitor',
    enabled: true,
    type: 'monitor',
    schedule: 60 * 60 * 1000,
    timeout: null,
  };

  const http = new DeadHttp(engine);
  engine.systems['http'] = http;

  const reloaded: string[] = [];
  engine.loadSystems = async () => { reloaded.push('systems'); };

  await engine.execMonitor('monitor');

  expect(http.dropped).toBe(true);
  expect(engine.systems['http']).toBeUndefined();
  expect(reloaded).toEqual(['systems']);

  clearTimeout(engine.tasks['monitor']!.timeout!);
  rmSync(engine.work, { recursive: true, force: true });
});

test('execMonitor leaves a healthy http system loaded', async () => {
  const engine = buildEngine();
  engine.state = 'exec';
  engine.tasks['monitor'] = {
    id: 'monitor',
    enabled: true,
    type: 'monitor',
    schedule: 60 * 60 * 1000,
    timeout: null,
  };

  const http = new AliveHttp(engine);
  engine.systems['http'] = http;

  const reloaded: string[] = [];
  engine.loadSystems = async () => { reloaded.push('systems'); };

  await engine.execMonitor('monitor');

  expect(engine.systems['http']).toBe(http);
  expect(reloaded).toEqual([]);

  clearTimeout(engine.tasks['monitor']!.timeout!);
  rmSync(engine.work, { recursive: true, force: true });
});

test('execMonitor drops and reloads a watch system with no watchers', async () => {
  const engine = buildEngine();
  engine.state = 'exec';
  engine.tasks['monitor'] = {
    id: 'monitor',
    enabled: true,
    type: 'monitor',
    schedule: 60 * 60 * 1000,
    timeout: null,
  };

  const watcher = new DeadWatch(engine);
  engine.systems['watch'] = watcher;

  const reloaded: string[] = [];
  engine.loadSystems = async () => { reloaded.push('systems'); };

  await engine.execMonitor('monitor');

  expect(watcher.dropped).toBe(true);
  expect(engine.systems['watch']).toBeUndefined();
  expect(reloaded).toEqual(['systems']);

  clearTimeout(engine.tasks['monitor']!.timeout!);
  rmSync(engine.work, { recursive: true, force: true });
});

test('execMonitor leaves a healthy watch system loaded', async () => {
  const engine = buildEngine();
  engine.state = 'exec';
  engine.tasks['monitor'] = {
    id: 'monitor',
    enabled: true,
    type: 'monitor',
    schedule: 60 * 60 * 1000,
    timeout: null,
  };

  const watcher = new AliveWatch(engine);
  engine.systems['watch'] = watcher;

  const reloaded: string[] = [];
  engine.loadSystems = async () => { reloaded.push('systems'); };

  await engine.execMonitor('monitor');

  expect(engine.systems['watch']).toBe(watcher);
  expect(reloaded).toEqual([]);

  clearTimeout(engine.tasks['monitor']!.timeout!);
  rmSync(engine.work, { recursive: true, force: true });
});

test('execMonitor ignores http and watch systems that never loaded', async () => {
  const engine = buildEngine();
  engine.state = 'exec';
  engine.tasks['monitor'] = {
    id: 'monitor',
    enabled: true,
    type: 'monitor',
    schedule: 60 * 60 * 1000,
    timeout: null,
  };

  const reloaded: string[] = [];
  engine.loadSystems = async () => { reloaded.push('systems'); };

  await engine.execMonitor('monitor');

  expect(engine.systems['http']).toBeUndefined();
  expect(engine.systems['watch']).toBeUndefined();
  expect(reloaded).toEqual([]);

  clearTimeout(engine.tasks['monitor']!.timeout!);
  rmSync(engine.work, { recursive: true, force: true });
});

// --- orchestrator tool registry ---

class FakeTool extends Tool {
  public override readonly meta: ToolMeta;
  constructor(engine: Engine, readonly name: string, readonly group: string) {
    super(engine);
    this.meta = {
      type: 'function',
      group,
      function: { name, description: name, parameters: { type: 'object', properties: {}, required: [] } },
    };
  }
  async call(): Promise<{ [key: string]: any }> {
    return { ok: true };
  }
}

test('loadAgents gives the orchestrator every loaded tool', async () => {
  const engine = buildEngine();
  engine.tools['web_search'] = new FakeTool(engine, 'web_search', 'web');
  engine.tools['read_file'] = new FakeTool(engine, 'read_file', 'filesystem');
  engine.tools['end_chat'] = new FakeTool(engine, 'end_chat', 'control');

  await engine.loadAgents();

  const orchestrator = engine.agents['marvin']!;
  expect(Object.keys(orchestrator.tools).sort()).toEqual(Object.keys(engine.tools).sort());
  rmSync(engine.work, { recursive: true, force: true });
});

test('the orchestrator sees tools registered after load', async () => {
  const engine = buildEngine();
  engine.tools['web_search'] = new FakeTool(engine, 'web_search', 'web');

  await engine.loadAgents();
  const orchestrator = engine.agents['marvin']!;

  // simulate a tool registered later (mcp reconnect, late registration)
  engine.tools['late_tool'] = new FakeTool(engine, 'late_tool', 'late');

  expect(orchestrator.tools['late_tool']).toBe(engine.tools['late_tool']!);
  // and it shows up in the schema handed to the model
  const schema = orchestrator.loadChat('schema-check').tools || [];
  expect(schema.some(t => t.function.name === 'late_tool')).toBe(true);
  rmSync(engine.work, { recursive: true, force: true });
});

test('a configured agent still gets only its tool groups', async () => {
  const engine = buildEngine();
  engine.models['mock.model'] = { enabled: true, default: true, model: 'mock' } as never;
  engine.tools['web_search'] = new FakeTool(engine, 'web_search', 'web');
  engine.tools['read_file'] = new FakeTool(engine, 'read_file', 'filesystem');
  engine.tools['end_chat'] = new FakeTool(engine, 'end_chat', 'control');
  engine.config.agents['researcher'] = { enabled: true, model: 'mock.model', tools: ['web'], channels: {} };

  await engine.loadAgents();

  const agent = engine.agents['researcher']!;
  expect(Object.keys(agent.tools).sort()).toEqual(['end_chat', 'web_search']);
  // adding a tool later must not leak into a scoped agent
  engine.tools['late_tool'] = new FakeTool(engine, 'late_tool', 'late');
  expect(agent.tools['late_tool']).toBeUndefined();
  rmSync(engine.work, { recursive: true, force: true });
});

// ==================== lifecycle hardening ====================

test('execTask reschedules when the agent throws', async () => {
  const engine = buildEngine();
  engine.state = 'exec';
  const agent = new Agent(engine, { id: 'marvin', enabled: true, identity: '', channels: {}, model: {} as never });
  engine.agents['marvin'] = agent;
  agent.sendChat = async () => { throw new Error('model exploded'); };

  engine.tasks['boom'] = {
    id: 'boom', enabled: true, type: 'task', agent, schedule: 60_000, timeout: null, input: 'x',
  };

  await engine.execTask('boom');

  expect(engine.tasks['boom']!.timeout).toBeTruthy();
  expect(engine.tasks['boom']!.running).toBe(false);
  clearTimeout(engine.tasks['boom']!.timeout!);
  rmSync(engine.work, { recursive: true, force: true });
});

test('execTask reschedules when a channel throws', async () => {
  const engine = buildEngine();
  engine.state = 'exec';
  const agent = new Agent(engine, { id: 'marvin', enabled: true, identity: '', channels: { bad: 'C1' }, model: {} as never });
  engine.agents['marvin'] = agent;
  agent.sendChat = async () => ({ content: 'article', steps: 1, usage: 0 });
  engine.channels['bad'] = {
    sendMessage: async () => { throw new Error('slack is down'); },
  } as never;

  engine.tasks['post'] = {
    id: 'post', enabled: true, type: 'task', agent, schedule: 60_000, timeout: null, input: 'x',
  };

  await engine.execTask('post');

  expect(engine.tasks['post']!.timeout).toBeTruthy();
  clearTimeout(engine.tasks['post']!.timeout!);
  rmSync(engine.work, { recursive: true, force: true });
});

test('execTask never runs the same task twice at once', async () => {
  const engine = buildEngine();
  engine.state = 'exec';
  const agent = new Agent(engine, { id: 'marvin', enabled: true, identity: '', channels: {}, model: {} as never });
  engine.agents['marvin'] = agent;

  let calls = 0;
  let release!: () => void;
  agent.sendChat = async () => {
    calls++;
    await new Promise<void>((resolve) => { release = resolve; });
    return { content: 'done', steps: 1, usage: 0 };
  };

  engine.tasks['slow'] = {
    id: 'slow', enabled: true, type: 'task', agent, schedule: 60_000, timeout: null, input: 'x',
  };

  const first = engine.execTask('slow');
  // let the first run reach its await
  await new Promise((resolve) => setTimeout(resolve, 10));
  const second = engine.execTask('slow');
  await second;

  expect(calls).toBe(1);
  release();
  await first;
  expect(engine.tasks['slow']!.running).toBe(false);

  clearTimeout(engine.tasks['slow']!.timeout!);
  rmSync(engine.work, { recursive: true, force: true });
});

test('execMonitor survives a failing mcp reload and keeps its chain', async () => {
  const engine = buildEngine();
  engine.state = 'exec';
  const agent = new Agent(engine, { id: 'marvin', enabled: true, identity: '', channels: {}, model: {} as never });
  engine.agents['marvin'] = agent;

  engine.tasks['monitor'] = {
    id: 'monitor', enabled: true, type: 'monitor', agent, schedule: 60_000, timeout: null,
  } as Task;

  engine.config.mcps = { broken: { enabled: true, command: 'x', args: [] } };
  engine.mcps['broken'] = { ping: async () => false, tools: {} } as never;
  engine.loadMcp = async () => { throw new Error('spawn failed'); };

  await engine.execMonitor('monitor');

  expect(engine.tasks['monitor']!.timeout).toBeTruthy();
  clearTimeout(engine.tasks['monitor']!.timeout!);
  rmSync(engine.work, { recursive: true, force: true });
});

test('execSweep backs off while idle and clamps, then resets on reclaimed chats', async () => {
  const engine = buildEngine();
  engine.state = 'exec';
  const agent = new Agent(engine, { id: 'marvin', enabled: true, identity: '', channels: {}, model: {} as never });
  engine.agents['marvin'] = agent;
  engine.tasks['sweep'] = {
    id: 'sweep', enabled: true, type: 'sweep', agent, schedule: constants.SWEEP_MIN_MS, timeout: null,
  } as Task;

  await engine.execSweep('sweep');
  expect(engine.tasks['sweep']!.schedule).toBe(2 * 60 * 60 * 1000);

  await engine.execSweep('sweep');
  expect(engine.tasks['sweep']!.schedule).toBe(4 * 60 * 60 * 1000);

  // 4h * 2 would be 8h: clamped to the max
  await engine.execSweep('sweep');
  expect(engine.tasks['sweep']!.schedule).toBe(constants.SWEEP_MAX_MS);

  // a reclaimable chat resets the interval
  mkdirSync(join(engine.work, 'chats'), { recursive: true });
  const stale = join(engine.work, 'chats', 'task-marvin-gone.json');
  writeFileSync(stale, JSON.stringify(chatWith([{ role: 'user', content: 'gone' }])));
  const old = new Date(Date.now() - constants.CHAT_TTL_MS - 1000);
  utimesSync(stale, old, old);

  await engine.execSweep('sweep');
  expect(engine.tasks['sweep']!.schedule).toBe(constants.SWEEP_MIN_MS);

  clearTimeout(engine.tasks['sweep']!.timeout!);
  rmSync(engine.work, { recursive: true, force: true });
});

// ==================== publish guard + per-task limits ====================

function postEngine(): { engine: Engine; agent: Agent; posts: string[] } {
  const engine = buildEngine();
  engine.state = 'exec';
  const agent = new Agent(engine, { id: 'marvin', enabled: true, identity: '', channels: { test: 'C1' }, model: {} as never });
  engine.agents['marvin'] = agent;

  const posts: string[] = [];
  engine.channels['test'] = {
    sendMessage: async (message: { content: string }) => { posts.push(message.content); return { ts: '1', ok: true, error: '' }; },
  } as never;

  return { engine, agent, posts };
}

test('execTask does not publish empty, truncated, or too-short results', async () => {
  const cases: Array<{ result: { content: string; steps: number; usage: number; truncated?: boolean }; min?: number }> = [
    { result: { content: '   ', steps: 1, usage: 0 } },
    { result: { content: 'partial answer', steps: 20, usage: 0, truncated: true } },
    { result: { content: 'too short', steps: 1, usage: 0 }, min: 100 },
  ];

  for (const [i, testCase] of cases.entries()) {
    const { engine, agent, posts } = postEngine();
    agent.sendChat = async () => testCase.result;

    engine.tasks[`guard-${i}`] = {
      id: `guard-${i}`, enabled: true, type: 'task', agent, schedule: 60_000, timeout: null, input: 'x', minContentChars: testCase.min,
    };

    await engine.execTask(`guard-${i}`);

    expect(posts).toEqual([]);
    clearTimeout(engine.tasks[`guard-${i}`]!.timeout!);
    rmSync(engine.work, { recursive: true, force: true });
  }
});

test('execTask publishes a result that passes the guard', async () => {
  const { engine, agent, posts } = postEngine();
  agent.sendChat = async () => ({ content: '  the finished article  ', steps: 1, usage: 0 });

  engine.tasks['ok'] = {
    id: 'ok', enabled: true, type: 'task', agent, schedule: 60_000, timeout: null, input: 'x', minContentChars: 10,
  };

  await engine.execTask('ok');

  expect(posts).toEqual(['the finished article']);
  clearTimeout(engine.tasks['ok']!.timeout!);
  rmSync(engine.work, { recursive: true, force: true });
});

test('execTask publishes through the plan and skips the fallback message', async () => {
  const engine = buildEngine();
  engine.state = 'exec';
  const agent = new Agent(engine, { id: 'marvin', enabled: true, identity: '', channels: { test: 'C1' }, model: {} as never });
  engine.agents['marvin'] = agent;

  const started: Plan[] = [];
  const updates: Plan[] = [];
  const messages: Message[] = [];
  engine.channels['test'] = {
    sendMessage: async (message: Message) => { messages.push(message); return { ts: '1', ok: true, error: '' }; },
    startPlan: async (plan: Plan) => { started.push(plan); return { ok: true, ref: { channel: 'C1', messageId: 'm1' } }; },
    updatePlan: async (_ref: PlanRef, plan: Plan) => { updates.push(plan); return { ok: true }; },
  } as never;

  agent.sendChat = async (_chatId, _message, _memorize, _maxSteps, _runTimeoutMs, onEvent) => {
    await onEvent?.({ step: 1, status: 'in_progress', title: 'Step 1' });
    await onEvent?.({ step: 1, status: 'complete', title: 'Step 1' });
    return { content: 'final answer', steps: 1, usage: 0 };
  };

  engine.tasks['plan'] = {
    id: 'plan', enabled: true, type: 'task', agent, schedule: 60_000, timeout: null, input: 'x',
  };

  await engine.execTask('plan');

  expect(started.length).toBe(1);
  expect(started[0]!.title).toBe('marvin · plan');
  expect(updates.length).toBeGreaterThan(0);
  const final = updates.at(-1)!;
  expect(final.tasks.at(-1)!.id).toBe('step-1');
  expect(final.tasks.at(-1)!.status).toBe('complete');
  // the answer is a reply under the plan, not a fallback card
  expect(messages.length).toBe(1);
  expect(messages[0]!.content).toBe('final answer');
  expect(messages[0]!.thread).toBe('m1');
  expect(messages[0]!.agent).toBeUndefined();

  clearTimeout(engine.tasks['plan']!.timeout!);
  rmSync(engine.work, { recursive: true, force: true });
});

test('execTask does not report an empty result when end_chat stopped the run', async () => {
  const engine = buildEngine();
  engine.state = 'exec';
  const agent = new Agent(engine, { id: 'marvin', enabled: true, identity: '', channels: { test: 'C1' }, model: {} as never });
  engine.agents['marvin'] = agent;

  const updates: Plan[] = [];
  const messages: Message[] = [];
  engine.channels['test'] = {
    sendMessage: async (message: Message) => { messages.push(message); return { ts: '1', ok: true, error: '' }; },
    startPlan: async () => ({ ok: true, ref: { channel: 'C1', messageId: 'm1' } }),
    updatePlan: async (_ref: PlanRef, plan: Plan) => { updates.push(plan); return { ok: true }; },
  } as never;

  agent.sendChat = async (_chatId, _message, _memorize, _maxSteps, _runTimeoutMs, onEvent) => {
    await onEvent?.({ step: 1, status: 'in_progress', title: 'Thinking…', details: 'Step 1' });
    await onEvent?.({ step: 1, status: 'complete', title: '', remove: true });
    return { content: '', steps: 1, usage: 0, controlStop: true };
  };

  engine.tasks['control'] = {
    id: 'control', enabled: true, type: 'task', agent, schedule: 60_000, timeout: null, input: 'x',
  };

  await engine.execTask('control');

  // no error text and no fallback card, the card just closes its only step
  const final = updates.at(-1)!;
  expect(final.tasks.at(-1)!.title).toBe('Done');
  expect(final.tasks.at(-1)!.status).toBe('complete');
  expect(final.tasks.at(-1)!.output).toBeUndefined();
  expect(messages.length).toBe(0);

  clearTimeout(engine.tasks['control']!.timeout!);
  rmSync(engine.work, { recursive: true, force: true });
});

test('execTask skips missing, disabled, inputless, and agentless tasks and reschedules', async () => {
  const engine = buildEngine();
  engine.state = 'exec';
  const agent = new Agent(engine, { id: 'marvin', enabled: true, identity: '', channels: {}, model: {} as never });
  engine.agents['marvin'] = agent;

  const calls: string[] = [];
  agent.sendChat = async (_chatId, message) => { calls.push(message); return { content: 'ok', steps: 1, usage: 0 }; };

  engine.tasks['off'] = { id: 'off', enabled: false, type: 'task', agent, schedule: 60_000, timeout: null, input: 'x' };
  engine.tasks['blank'] = { id: 'blank', enabled: true, type: 'task', agent, schedule: 60_000, timeout: null, input: '' };
  engine.tasks['orphan'] = { id: 'orphan', enabled: true, type: 'task', schedule: 60_000, timeout: null, input: 'x' };
  const offAgent = new Agent(engine, { id: 'off-agent', enabled: false, identity: '', channels: {}, model: {} as never });
  engine.tasks['agent-off'] = { id: 'agent-off', enabled: true, type: 'task', agent: offAgent, schedule: 60_000, timeout: null, input: 'x' };

  // no task at all, and a task skipped because the engine is not running
  await engine.execTask('missing');
  const state = engine.state;
  engine.state = 'load';
  await engine.execTask('off');
  engine.state = state;

  for (const id of ['off', 'blank', 'orphan', 'agent-off']) await engine.execTask(id);

  expect(calls).toEqual([]);
  for (const id of ['off', 'blank', 'orphan', 'agent-off']) {
    expect(engine.tasks[id]!.running).toBe(false);
    expect(engine.tasks[id]!.timeout).toBeTruthy();
    clearTimeout(engine.tasks[id]!.timeout!);
  }

  rmSync(engine.work, { recursive: true, force: true });
});

test('execTask publishes to every channel and keeps going after failures', async () => {
  const engine = buildEngine();
  engine.state = 'exec';
  const agent = new Agent(engine, {
    id: 'marvin', enabled: true, identity: '', model: {} as never,
    channels: { good: 'C1', throwing: 'C2', refused: 'C3', gone: 'C4' },
  });
  engine.agents['marvin'] = agent;
  agent.sendChat = async () => ({ content: ' article ', steps: 1, usage: 0 });

  const posts: string[] = [];
  engine.channels['good'] = {
    sendMessage: async (message: { content: string }) => { posts.push(message.content); return { ts: '1', ok: true, error: '' }; },
  } as never;
  engine.channels['throwing'] = {
    sendMessage: async () => { throw new Error('channel exploded'); },
  } as never;
  engine.channels['refused'] = {
    sendMessage: async () => ({ ts: '', ok: false, error: 'not_authorized' }),
  } as never;
  // 'gone' is configured on the agent but no such channel exists

  engine.tasks['fanout'] = {
    id: 'fanout', enabled: true, type: 'task', agent, schedule: 60_000, timeout: null, input: 'x',
  };

  await engine.execTask('fanout');

  expect(posts).toEqual(['article']);
  expect(engine.tasks['fanout']!.running).toBe(false);
  expect(engine.tasks['fanout']!.timeout).toBeTruthy();

  clearTimeout(engine.tasks['fanout']!.timeout!);
  rmSync(engine.work, { recursive: true, force: true });
});

test('execTask does not publish or throw when sendChat returns an error', async () => {
  const { engine, agent, posts } = postEngine();
  agent.sendChat = async () => ({ content: '', steps: 0, usage: 0, error: 'model failed' });

  engine.tasks['err'] = {
    id: 'err', enabled: true, type: 'task', agent, schedule: 60_000, timeout: null, input: 'x',
  };

  await engine.execTask('err');

  expect(posts).toEqual([]);
  expect(engine.tasks['err']!.running).toBe(false);
  expect(engine.tasks['err']!.timeout).toBeTruthy();

  clearTimeout(engine.tasks['err']!.timeout!);
  rmSync(engine.work, { recursive: true, force: true });
});

test('execTask passes per-task maxSteps and runTimeoutMs to the agent', async () => {
  const { engine, agent } = postEngine();
  const calls: Array<{ maxSteps?: number; runTimeoutMs?: number }> = [];
  agent.sendChat = async (_chatId, _message, _memorize, maxSteps, runTimeoutMs) => {
    calls.push({ maxSteps, runTimeoutMs });
    return { content: 'ok', steps: 1, usage: 0 };
  };

  engine.tasks['limits'] = {
    id: 'limits', enabled: true, type: 'task', agent, schedule: 60_000, timeout: null, input: 'x',
    maxSteps: 5, runTimeoutMs: 120_000,
  };
  engine.tasks['defaults'] = {
    id: 'defaults', enabled: true, type: 'task', agent, schedule: 60_000, timeout: null, input: 'x',
  };

  await engine.execTask('limits');
  await engine.execTask('defaults');

  expect(calls).toEqual([
    { maxSteps: 5, runTimeoutMs: 120_000 },
    { maxSteps: constants.DEFAULT_MAX_STEPS, runTimeoutMs: constants.TASK_RUN_TIMEOUT_MS },
  ]);

  clearTimeout(engine.tasks['limits']!.timeout!);
  clearTimeout(engine.tasks['defaults']!.timeout!);
  rmSync(engine.work, { recursive: true, force: true });
});

test('loadTasks clamps per-task limits and defaults the timeout', async () => {
  const engine = buildEngine();
  engine.agents['marvin'] = new Agent(engine, {
    id: 'marvin', enabled: true, identity: '', channels: {}, model: {} as never,
  });
  engine.config.tasks = {
    high: { enabled: true, agent: 'marvin', schedule: 60, input: 'x', maxSteps: 500, runTimeoutMs: 1, minContentChars: -5 },
    low: { enabled: true, agent: 'marvin', schedule: 60, input: 'x', maxSteps: 0, runTimeoutMs: 9_999_999, minContentChars: 999_999_999 },
    plain: { enabled: true, agent: 'marvin', schedule: 60, input: 'x' },
  };

  await engine.loadTasks();

  expect(engine.tasks['high']!.maxSteps).toBe(constants.TASK_MAX_STEPS_MAX);
  expect(engine.tasks['high']!.runTimeoutMs).toBe(constants.TASK_RUN_TIMEOUT_MIN_MS);
  expect(engine.tasks['high']!.minContentChars).toBe(0);

  expect(engine.tasks['low']!.maxSteps).toBe(constants.TASK_MAX_STEPS_MIN);
  expect(engine.tasks['low']!.runTimeoutMs).toBe(constants.TASK_RUN_TIMEOUT_MAX_MS);
  expect(engine.tasks['low']!.minContentChars).toBe(constants.TASK_MIN_CONTENT_MAX);

  expect(engine.tasks['plain']!.maxSteps).toBeUndefined();
  expect(engine.tasks['plain']!.runTimeoutMs).toBe(constants.TASK_RUN_TIMEOUT_MS);
  expect(engine.tasks['plain']!.minContentChars).toBe(0);

  rmSync(engine.work, { recursive: true, force: true });
});

test('loadTasks resolves literal, markdown-file, and TASK.md inputs', async () => {
  const engine = buildEngine();
  engine.agents['marvin'] = new Agent(engine, {
    id: 'marvin', enabled: true, identity: '', channels: {}, model: {} as never,
  });

  // a task prompt stored in tasks/<id>/TASK.md
  mkdirSync(join(engine.work, 'tasks', 'dir'), { recursive: true });
  writeFileSync(join(engine.work, 'tasks', 'dir', 'TASK.md'), 'from task dir\n');
  // an explicit .md prompt file
  const promptPath = join(engine.work, 'prompt.md');
  writeFileSync(promptPath, 'from prompt file\n');

  engine.config.tasks = {
    literal: { enabled: true, agent: 'marvin', schedule: 60, input: 'just a prompt' },
    file: { enabled: true, agent: 'marvin', schedule: 60, input: promptPath },
    dir: { enabled: true, agent: 'marvin', schedule: 60 },
    none: { enabled: true, agent: 'marvin', schedule: 60 },
    ghost: { enabled: true, agent: 'nope', schedule: 60, input: 'x' },
  };

  await engine.loadTasks();

  expect(engine.tasks['literal']!.input).toBe('just a prompt');
  expect(engine.tasks['literal']!.enabled).toBe(true);
  expect(engine.tasks['file']!.input).toBe('from prompt file');
  expect(engine.tasks['dir']!.input).toBe('from task dir');
  // no input anywhere -> disabled
  expect(engine.tasks['none']!.input).toBeUndefined();
  expect(engine.tasks['none']!.enabled).toBe(false);
  // unknown agent -> task never created
  expect(engine.tasks['ghost']).toBeUndefined();

  rmSync(engine.work, { recursive: true, force: true });
});

test('loadTasks treats config schedules as seconds and clamps invalid values', async () => {
  const engine = buildEngine();
  engine.agents['marvin'] = new Agent(engine, {
    id: 'marvin', enabled: true, identity: '', channels: {}, model: {} as never,
  });
  engine.config.tasks = {
    hourly: { enabled: true, agent: 'marvin', schedule: 3600, input: 'x' },
    minute: { enabled: true, agent: 'marvin', schedule: 60, input: 'x' },
    fractional: { enabled: true, agent: 'marvin', schedule: 90.9, input: 'x' },
    zero: { enabled: true, agent: 'marvin', schedule: 0, input: 'x' },
    negative: { enabled: true, agent: 'marvin', schedule: -5, input: 'x' },
    broken: { enabled: true, agent: 'marvin', schedule: Number.NaN, input: 'x' },
  };

  await engine.loadTasks();

  // seconds in config -> milliseconds on the task
  expect(engine.tasks['hourly']!.schedule).toBe(3_600_000);
  expect(engine.tasks['minute']!.schedule).toBe(60_000);
  expect(engine.tasks['fractional']!.schedule).toBe(90_000);

  // invalid values fall back to the default (never a 0ms hot loop)
  for (const id of ['zero', 'negative', 'broken']) {
    expect(engine.tasks[id]!.schedule).toBe(constants.TASK_SCHEDULE_DEFAULT_SECONDS * 1000);
  }

  rmSync(engine.work, { recursive: true, force: true });
});

test('saveConfig persists the in-memory config to marvin.json', () => {
  const engine = buildEngine();
  engine.config.settings.name = 'saved-agent';

  engine.saveConfig();

  const file = join(engine.work, 'marvin.json');
  expect(existsSync(file)).toBe(true);
  expect(JSON.parse(readFileSync(file, 'utf8')).settings.name).toBe('saved-agent');

  rmSync(engine.work, { recursive: true, force: true });
});

// ==================== exec routing ====================

test('exec schedules every task by type and fires it after its delay', async () => {
  const engine = buildEngine();
  engine.state = 'load';

  const ran: string[] = [];
  engine.execTask = (async (taskId: string) => { ran.push(`task:${taskId}`); }) as typeof engine.execTask;
  engine.execMonitor = (async (taskId: string) => { ran.push(`monitor:${taskId}`); }) as typeof engine.execMonitor;
  engine.execSweep = (async (taskId: string) => { ran.push(`sweep:${taskId}`); }) as typeof engine.execSweep;

  const base = { enabled: true, schedule: 5, timeout: null } as Task;
  engine.tasks['article'] = { ...base, id: 'article', type: 'task' } as Task;
  engine.tasks['health'] = { ...base, id: 'health', type: 'monitor' } as Task;
  engine.tasks['cache'] = { ...base, id: 'cache', type: 'sweep' } as Task;

  await engine.exec();

  expect(engine.state).toBe('exec');
  expect(ran).toEqual([]); // nothing runs synchronously

  await new Promise((resolve) => setTimeout(resolve, 50));

  expect(ran.sort()).toEqual(['monitor:health', 'sweep:cache', 'task:article']);

  for (const task of Object.values(engine.tasks)) {
    if (task.timeout) clearTimeout(task.timeout);
  }
  rmSync(engine.work, { recursive: true, force: true });
});

// ==================== prompt-cache guards ====================

// These tests guard prompt-cache efficiency end to end: they drive the real
// OpenAI provider and inspect the request bodies it would put on the wire.
// OpenAI caches on an exact prefix (tools first, then messages), so any
// reordering or per-step rewrite of the early prompt defeats the cache.

const origFetch = globalThis.fetch;

// requests captured from the mocked fetch, in order
let bodies: Array<{ [key: string]: any }> = [];

// reply shapes the mocked API returns, consumed in order
let script: Array<() => { [key: string]: any }> = [];

function installFetch(replies: Array<() => { [key: string]: any }>) {
  bodies = [];
  script = replies;
  let call = 0;

  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)) as { [key: string]: any });
    const next = script[Math.min(call++, script.length - 1)]!;
    return new Response(JSON.stringify(next()), { status: 200 });
  }) as typeof fetch;
}

function restoreFetch() {
  globalThis.fetch = origFetch;
}

// a tool-call step: the model asks to run `echo`
function toolStep(id: string) {
  return () => ({
    id: `resp-${id}`,
    choices: [{
      finish_reason: 'tool_calls',
      index: 0,
      message: {
        role: 'assistant',
        content: '',
        tool_calls: [{
          id,
          type: 'function',
          function: { name: 'echo', arguments: '{"text":"hi"}' },
        }],
      },
    }],
    usage: { prompt_tokens: 10, completion_tokens: 1 },
  });
}

// a final text step: the model ends the turn
function stopStep(content: string) {
  return () => ({
    id: `resp-${content}`,
    choices: [{ finish_reason: 'stop', index: 0, message: { role: 'assistant', content } }],
    usage: { prompt_tokens: 10, completion_tokens: 1 },
  });
}

// a forced memorize step: the model calls `memory_remember`
function rememberStep(content: string) {
  return () => ({
    id: 'resp-memory_remember',
    choices: [{
      finish_reason: 'tool_calls',
      index: 0,
      message: {
        role: 'assistant',
        content: '',
        tool_calls: [{
          id: 'm1',
          type: 'function',
          function: { name: 'memory_remember', arguments: JSON.stringify({ content }) },
        }],
      },
    }],
    usage: { prompt_tokens: 10, completion_tokens: 1 },
  });
}

class EchoTool extends Tool {
  public meta: ToolMeta = {
    type: 'function',
    group: 'general',
    function: {
      name: 'echo',
      description: 'echo the input',
      parameters: { type: 'object', properties: { text: { type: 'string', description: 'text to echo' } } },
    },
  };

  async call(): Promise<{ [key: string]: any }> {
    return { ok: true };
  }
}

function buildHarness(replies: Array<() => { [key: string]: any }>, memory = false): {
  engine: Engine;
  agent: Agent;
} {
  const engine = new Engine();
  engine.state = 'exec';
  engine.work = mkdtempSync(join(tmpdir(), 'marvin-cache-'));
  engine.config = {
    timestamp: Date.now(),
    settings: { name: 'marvin', host: '127.0.0.1', port: 7331, logLevel: 'info', apiToken: 'changeme', memory },
    channels: {},
    models: {},
    agents: {},
    tasks: {},
    mcps: {},
  } as Config;

  const model = new OpenaiModel(engine, {
    model: 'gpt-4o',
    baseUrl: 'https://api.test',
    apiKey: 'sk-test',
  });

  const agent = new Agent(engine, {
    id: 'marvin',
    identity: 'You are marvin.',
    channels: {},
    model,
  });
  engine.agents['marvin'] = agent;
  agent.tools['echo'] = new EchoTool(engine);

  if (memory) {
    engine.tools['memory_remember'] = new RememberTool(engine);
    agent.tools['memory_remember'] = engine.tools['memory_remember']!;
  }

  installFetch(replies);
  return { engine, agent };
}

function cleanup(engine: Engine) {
  restoreFetch();
  rmSync(engine.work, { recursive: true, force: true });
}

// the wire shape OpenAI builds for one stored message (see OpenaiModel.sendChat)
function wire(messages: Message[]): unknown[] {
  return messages.map((m) => JSON.parse(JSON.stringify({
    role: m.role,
    content: m.content,
    tool_call_id: m.toolId,
    tool_calls: m.tools?.map((t) => ({
      id: t.id,
      type: 'function',
      function: { name: t.name, arguments: JSON.stringify(t.arguments) },
    })),
  })));
}

// index of the first message that differs between two requests
function divergence(a: unknown[], b: unknown[]): number {
  let i = 0;
  while (i < a.length && i < b.length && JSON.stringify(a[i]) === JSON.stringify(b[i])) i++;
  return i;
}

// assert that `next` reuses the first `count` messages of `prev` byte for byte
function expectReusedPrefix(prev: unknown[], next: unknown[], count: number) {
  const at = divergence(prev, next);
  if (at !== count) {
    throw new Error([
      `prompt-cache prefix broke at message ${at} (expected ${count})`,
      `prev[${at}]: ${JSON.stringify(prev[at])}`,
      `next[${at}]: ${JSON.stringify(next[at])}`,
    ].join('\n'));
  }
}

test('cache: tool-loop steps reuse the whole prompt prefix', async () => {
  const { engine, agent } = buildHarness([toolStep('t1'), toolStep('t2'), stopStep('done')]);

  try {
    await agent.sendChat('cache-loop', 'hello');
    expect(bodies.length).toBe(3);

    // the tool list is serialized before messages: it must never change
    for (const body of bodies) expect(body.tools).toEqual(bodies[0]!.tools);

    // only the trailing budget progresses; every earlier message is reused
    for (let i = 1; i < bodies.length; i++) {
      const prev = bodies[i - 1]!.messages;
      const next = bodies[i]!.messages;
      expectReusedPrefix(prev, next, prev.length - 1);
      expect(String(next.at(-1)!.content)).toContain(`- Budget: step ${i + 1} of`);
    }

    // context is injected once, right before the real user message
    expect(bodies[0]!.messages[1].role).toBe('user');
    expect(String(bodies[0]!.messages[1].content)).toContain('[Auto-loaded context, not a user request]');
    expect(bodies[0]!.messages[2]).toEqual({ role: 'user', content: 'hello' });
  } finally {
    cleanup(engine);
  }
});

test('cache: a new turn reuses the persisted transcript as its prefix', async () => {
  const { engine, agent } = buildHarness([stopStep('first'), stopStep('second')]);

  try {
    await agent.sendChat('cache-turn', 'one');
    const persisted = wire(agent.loadChat('cache-turn').messages);

    // the transient context/budget is never persisted
    expect(persisted.map((m: any) => m.content).join('\n')).not.toContain('[Auto-loaded context');

    await agent.sendChat('cache-turn', 'two');
    expect(bodies.length).toBe(2);

    // turn 2 starts with turn 1's saved history verbatim
    expectReusedPrefix(persisted, bodies[1]!.messages, persisted.length);
    expect(bodies[1]!.tools).toEqual(bodies[0]!.tools);
  } finally {
    cleanup(engine);
  }
});

test('cache: the memorize fork reuses the tool list and transcript prefix', async () => {
  const { engine, agent } = buildHarness([stopStep('done'), rememberStep('liked tea')], true);

  try {
    await agent.sendChat('cache-memo', 'hello');
    expect(bodies.length).toBe(2);

    const persisted = wire(agent.loadChat('cache-memo').messages);

    // the fork must not rewrite the tools (that would invalidate the cached prefix)
    expect(bodies[1]!.tools).toEqual(bodies[0]!.tools);
    expect(bodies[1]!.tool_choice).toEqual({ type: 'function', function: { name: 'memory_remember' } });

    // and it starts from the persisted transcript, only appending the summarize prompt
    expectReusedPrefix(persisted, bodies[1]!.messages, persisted.length);
    expect(String(bodies[1]!.messages.at(-1)!.content)).toContain('Summarize anything worth remembering');
  } finally {
    cleanup(engine);
  }
});

test('cache: the tool list is identical on every request of a run and its fork', async () => {
  const { engine, agent } = buildHarness([toolStep('t1'), stopStep('done'), rememberStep('note')], true);

  try {
    await agent.sendChat('cache-tools', 'hello');
    expect(bodies.length).toBe(3); // two loop steps + one memorize fork

    const first = bodies[0]!.tools;
    for (const body of bodies) expect(body.tools).toEqual(first);

    // messages are only ever appended in order: each loop step extends the last one
    expect(divergence(bodies[0]!.messages, bodies[1]!.messages)).toBe(bodies[0]!.messages.length - 1);

    // the fork starts from the saved transcript, even after a tool loop
    const persisted = wire(agent.loadChat('cache-tools').messages);
    expectReusedPrefix(persisted, bodies[2]!.messages, persisted.length);
  } finally {
    cleanup(engine);
  }
});

test('pause clears task timers and resume re-arms them', async () => {
  const engine = buildEngine();
  engine.state = 'exec';
  engine.tasks['one'] = { id: 'one', enabled: true, type: 'task', schedule: 60_000, timeout: null } as Task;
  engine.tasks['two'] = { id: 'two', enabled: true, type: 'task', schedule: 60_000, timeout: null } as Task;

  for (const task of Object.values(engine.tasks)) {
    task.timeout = setTimeout(() => {}, 60_000);
  }

  expect(engine.pause()).toBe(true);
  expect(engine.paused).toBe(true);
  expect(Object.values(engine.tasks).every(task => task.timeout === null)).toBe(true);

  // a paused engine does not start a scheduled run
  const task = engine.tasks['one']!;
  task.running = true;
  await engine.execTask('one');
  expect(task.running).toBe(true); // untouched by the skipped run

  expect(engine.resume()).toBe(true);
  expect(engine.paused).toBe(false);
  expect(Object.values(engine.tasks).every(task => task.timeout !== null)).toBe(true);

  for (const task of Object.values(engine.tasks)) clearTimeout(task.timeout!);
  expect(engine.pause()).toBe(true);
  expect(engine.resume()).toBe(true);
  for (const task of Object.values(engine.tasks)) clearTimeout(task.timeout!);
});

test('loadTasks creates the hourly update task only when autoUpdate is enabled', async () => {
  const engine = buildEngine();
  engine.isTest = false;
  engine.agents['marvin'] = new Agent(engine, {
    id: 'marvin', enabled: true, identity: '', channels: {}, model: {} as never,
  });

  engine.config.settings.autoUpdate = true;
  await engine.loadTasks();
  expect(engine.tasks['update']).toBeDefined();
  expect(engine.tasks['update']!.type).toBe('update');
  expect(engine.tasks['update']!.schedule).toBe(constants.UPDATE_CHECK_MS);

  engine.tasks = {};
  engine.config.settings.autoUpdate = false;
  await engine.loadTasks();
  expect(engine.tasks['update']).toBeUndefined();
});

test('execUpdateCheck notifies the owner once per new version', async () => {
  const engine = buildEngine();
  engine.state = 'exec';
  engine.tasks['update'] = { id: 'update', enabled: true, type: 'update', schedule: 3_600_000, timeout: null } as Task;

  const messages: string[] = [];
  engine.channels['slack'] = {
    notify: async (text: string) => {
      messages.push(text);
      return true;
    },
  } as never;

  const original = globalThis.fetch;
  globalThis.fetch = (async () => ({
    ok: true,
    status: 200,
    statusText: 'OK',
    json: async () => ({ tag_name: 'v99.0.0', tarball_url: 'https://example.test/tarball' }),
  })) as never;

  try {
    await engine.execUpdateCheck('update');
    expect(messages.length).toBe(1);
    expect(messages[0]).toContain('99.0.0');

    // the same version is not announced again on the next hourly check
    await engine.execUpdateCheck('update');
    expect(messages.length).toBe(1);
  } finally {
    globalThis.fetch = original;
    clearTimeout(engine.tasks['update']!.timeout!);
  }
});

test('execUpdateCheck tolerates a failed GitHub request', async () => {
  const engine = buildEngine();
  engine.state = 'exec';
  engine.tasks['update'] = { id: 'update', enabled: true, type: 'update', schedule: 3_600_000, timeout: null } as Task;

  const original = globalThis.fetch;
  globalThis.fetch = (async () => { throw new Error('offline'); }) as never;

  try {
    await engine.execUpdateCheck('update');
    // still rescheduled for the next hour
    expect(engine.tasks['update']!.timeout).not.toBeNull();
  } finally {
    globalThis.fetch = original;
    clearTimeout(engine.tasks['update']!.timeout!);
  }
});

test('getStatus reports pause, version, and tasks', () => {
  const engine = buildEngine();
  engine.state = 'exec';
  engine.tasks['one'] = { id: 'one', enabled: true, type: 'task', schedule: 1000, timeout: null } as Task;
  engine.pause();

  const status = engine.readStatus();
  expect(status.state).toBe('exec');
  expect(status.paused).toBe(true);
  expect(status.tasks).toEqual([{ id: 'one', enabled: true, type: 'task', schedule: 1000 }]);
});

test('notify reaches every channel and tolerates failures', async () => {
  const engine = buildEngine();

  // no channels loaded: nothing to post to
  expect(await engine.sendNotification('hello')).toBe(false);

  const sent: string[] = [];
  engine.channels['slack'] = {
    notify: async (text: string) => {
      sent.push(`slack:${text}`);
      return true;
    },
  } as never;
  engine.channels['telegram'] = {
    notify: async (text: string) => {
      sent.push(`telegram:${text}`);
      return false;
    },
  } as never;

  expect(await engine.sendNotification('online')).toBe(true);
  expect(sent).toEqual(['slack:online', 'telegram:online']);

  // a throwing channel is swallowed and does not stop the others
  engine.channels['slack'] = { notify: async () => { throw new Error('down'); } } as never;
  engine.channels['telegram'] = { notify: async () => false } as never;
  expect(await engine.sendNotification('again')).toBe(false);

  // channels without notify support are skipped
  engine.channels = { legacy: {} as never };
  expect(await engine.sendNotification('legacy')).toBe(false);
});

test('formatNotification lists agents, task counts, and the start time', () => {
  const notice = formatNotification(
    '1.0.3',
    ['researcher', 'marvin'],
    { total: 4, enabled: 3 },
    new Date('2026-12-03T17:24:04.649Z'),
  );

  expect(notice).toBe([
    '**Marvin v1.0.3 is online**',
    '',
    '- Agents: **2** (marvin, researcher)',
    '- Tasks: **3 enabled** of 4 total',
    '- Started: 2026-12-03 17:24:04 UTC',
  ].join('\n'));
});

test('formatNotification handles an empty engine and fully enabled tasks', () => {
  expect(formatNotification('1.0.0', [], { total: 0, enabled: 0 })).toContain('- No agents loaded\n- No tasks configured');
  expect(formatNotification('1.0.0', ['marvin'], { total: 2, enabled: 2 })).toContain('- Agent: **1** (marvin)\n- Tasks: **2 enabled**');
});

test('exec posts the formatted online notice', async () => {
  const engine = buildEngine();
  engine.agents['marvin'] = new Agent(engine, {
    id: 'marvin',
    enabled: true,
    identity: '',
    channels: {},
    model: {} as never,
  });

  const sent: string[] = [];
  engine.sendNotification = async (text: string) => {
    sent.push(text);
    return true;
  };

  await engine.exec();

  expect(engine.state).toBe('exec');
  expect(sent.length).toBe(1);
  expect(sent[0]).toContain('**Marvin v');
  expect(sent[0]).toContain('- Agent: **1** (marvin)');
  expect(sent[0]).toContain('- No tasks configured');
  expect(sent[0]).toMatch(/- Started: \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} UTC$/);
});
