import { test, expect } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import Engine from '../engine.js';
import { Config, Task } from '../types.js';
import { Agent } from '../agent.js';
import StateWriteTool from './state_write.js';

function mockEngine(): { engine: Engine; home: string } {
  const home = mkdtempSync(join(tmpdir(), 'marvin-home-'));
  mkdirSync(home, { recursive: true });
  const config = {
    settings: { name: 'marvin', host: '127.0.0.1', port: 7331, logLevel: 'info', apiToken: 'changeme' },
    channels: {},
    models: {},
    agents: { researcher: { enabled: true, model: 'llm', channels: {} } },
    tasks: { daily: { enabled: true, agent: 'researcher', schedule: 3600, input: 'x' } },
    mcps: {},
  };
  writeFileSync(join(home, 'marvin.json'), JSON.stringify(config, null, 2));

  const engine = new Engine();
  engine.work = home;
  engine.config = config as unknown as Config;
  engine.agents['researcher'] = new Agent(engine, { id: 'researcher', enabled: true, channels: {} });
  engine.tasks['daily'] = {
    id: 'daily',
    enabled: true,
    type: 'task',
    agent: engine.agents['researcher'],
    schedule: 3600,
    timeout: null,
    input: 'x',
  } as Task;

  return { engine, home };
}

function cleanup(home: string) {
  rmSync(home, { recursive: true, force: true });
}

test('stateWrite tool metadata', () => {
  const { engine, home } = mockEngine();
  const tool = new StateWriteTool(engine);
  expect(tool.meta.function.name).toBe('state_write');
  expect(tool.meta.group).toBe('engine');
  cleanup(home);
});

test('stateWrite disables an agent live and on disk', async () => {
  const { engine, home } = mockEngine();
  const tool = new StateWriteTool(engine);

  const result = await tool.call({ area: 'agents', id: 'researcher', enabled: false });

  expect(result.ok).toBe(true);
  expect(engine.agents['researcher']!.enabled).toBe(false);
  const saved = JSON.parse(readFileSync(join(home, 'marvin.json'), 'utf-8'));
  expect(saved.agents.researcher.enabled).toBe(false);
  cleanup(home);
});

test('stateWrite disabling a task clears its timer', async () => {
  const { engine, home } = mockEngine();
  const tool = new StateWriteTool(engine);
  const task = engine.tasks['daily']!;
  task.timeout = setTimeout(() => {}, 60_000);

  const result = await tool.call({ area: 'tasks', id: 'daily', enabled: false });

  expect(result.ok).toBe(true);
  expect(task.enabled).toBe(false);
  expect(task.timeout).toBeNull();
  cleanup(home);
});

test('stateWrite enabling a task reschedules it while exec', async () => {
  const { engine, home } = mockEngine();
  engine.state = 'exec';
  const tool = new StateWriteTool(engine);
  const task = engine.tasks['daily']!;
  task.enabled = false;

  await tool.call({ area: 'tasks', id: 'daily', enabled: true });

  expect(task.enabled).toBe(true);
  expect(task.timeout).not.toBeNull();
  clearTimeout(task.timeout!);
  cleanup(home);
});

test('stateWrite rejects unknown area, id and missing params', async () => {
  const { engine, home } = mockEngine();
  const tool = new StateWriteTool(engine);

  const area = await tool.call({ area: 'models' as any, id: 'x', enabled: true });
  expect(area.error).toContain('unknown area');

  const missing = await tool.call({ area: 'agents', id: 'nope', enabled: true });
  expect(missing.error).toContain('not found');

  const noId = await tool.call({ area: 'agents', id: '', enabled: true });
  expect(noId.error).toContain('id');

  const noBool = await tool.call({ area: 'agents', id: 'researcher', enabled: 'yes' as any });
  expect(noBool.error).toContain('enabled');
  cleanup(home);
});
