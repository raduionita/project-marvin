import { test, expect } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import Engine from './engine.js';
import { Mcp } from './mcp.js';
import { Logger } from './logger.js';
import { Chat, Config, Task, Tool, ToolMeta } from './types.js';
import { Agent, type RunContext } from './agent.js';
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

  const calls: Array<[string | undefined, string, boolean | undefined, RunContext | undefined]> = [];
  agent.sendChat = async (chatId, message, memorize, _maxSteps, _runTimeoutMs, run) => {
    calls.push([chatId, message, memorize, run]);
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
    ['task-marvin-cont', 'do it', false, { kind: 'task', id: 'cont', outputs: [] }],
    [undefined, 'do it', false, { kind: 'task', id: 'stateless', outputs: [] }],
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
