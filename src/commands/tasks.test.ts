import { mock, test, expect } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, existsSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Config } from '../types.js';
import Engine from '../engine.js';
import { Logger } from '../logger.js';
import { buildPromptMocks, captureLogger } from '../helpers/tests.js';

// scripted answers consumed by the mocked @inquirer/prompts prompts
let answers: string[] = [];
const promptMocks = buildPromptMocks(() => answers);
mock.module('@inquirer/prompts', () => promptMocks);

// injectable editor prompt (no $EDITOR in tests)
let taskPromptSnippet = '';
mock.module('../terminal.js', () => ({ ...promptMocks, editor: async () => taskPromptSnippet }));

import TasksCommand from './tasks.js';
import { Agent } from '../agent.js';

function mockConfig(agents: Config['agents'], tasks: Config['tasks'] = {}): Config {
  return {
    settings: { name: 'marvin', port: 7331, host: '127.0.0.1', logLevel: 'info', apiToken: 'changeme' },
    channels: {},
    models: {},
    agents,
    tasks,
    mcps: {},
  } as Config;
}

test('tasks add writes TASK.md and persists config', async () => {
  const engine = new Engine();
  engine.work = mkdtempSync(join(tmpdir(), 'marvin-test-'));
  engine.config = mockConfig({
    'my-agent': { enabled: true, model: 'openai/gpt-4o-mini', channels: {} },
  });

  const cmd = new TasksCommand(engine, []);
  answers = ['', 'my-task', '7200'];
  taskPromptSnippet = 'do the thing every hour';
  await cmd.execAdd();

  // TASK.md created with the prompt
  const ppath = join(engine.work, 'tasks', 'my-task', 'TASK.md');
  expect(existsSync(ppath)).toBe(true);
  expect(readFileSync(ppath, 'utf8').trim()).toBe('do the thing every hour');

  // config entry persisted
  expect(engine.config.tasks!['my-task']).toEqual({
    enabled: true,
    agent: 'my-agent',
    schedule: 7200,
    continuous: false,
  });

  // config file persisted too
  const cpath = join(engine.work, 'marvin.json');
  expect(existsSync(cpath)).toBe(true);
});

test('tasks add schedules the task when the engine is running', async () => {
  const engine = new Engine();
  engine.state = 'exec';
  engine.work = mkdtempSync(join(tmpdir(), 'marvin-test-'));
  engine.config = mockConfig({
    'my-agent': { enabled: true, model: 'openai/gpt-4o-mini', channels: {} },
  });
  engine.agents['my-agent'] = new Agent(engine, {
    id: 'my-agent',
    enabled: true,
    identity: '',
    channels: {},
    model: {} as never,
  });

  const cmd = new TasksCommand(engine, []);
  answers = ['', 'live-task', '60'];
  taskPromptSnippet = 'run now';
  await cmd.execAdd();

  expect(engine.tasks['live-task']).toBeDefined();
  expect(engine.tasks['live-task']!.timeout).not.toBeNull();

  clearTimeout(engine.tasks['live-task']!.timeout!);
  rmSync(engine.work, { recursive: true, force: true });
});

test('tasks add refuses unknown agent', async () => {
  const engine = new Engine();
  engine.work = mkdtempSync(join(tmpdir(), 'marvin-test-'));
  engine.config = mockConfig({});

  const cmd = new TasksCommand(engine, ['add', 'ghost-agent']);
  await cmd.execAdd();

  expect(existsSync(join(engine.work, 'tasks', 'ghost-agent'))).toBe(false);
});

test('tasks add refuses existing task', async () => {
  const engine = new Engine();
  engine.work = mkdtempSync(join(tmpdir(), 'marvin-test-'));
  engine.config = mockConfig(
    { 'my-agent': { enabled: true, model: 'openai/gpt-4o-mini', channels: {} } },
    { 'my-task': { enabled: true, agent: 'my-agent', schedule: 3600 } },
  );

  const cmd = new TasksCommand(engine, []);
  answers = ['my-agent', 'my-task'];
  await cmd.execAdd();

  expect(Object.keys(engine.config.tasks!)).toEqual(['my-task']);
  expect(existsSync(join(engine.work, 'tasks', 'my-task'))).toBe(false);
});

test('tasks add skips TASK.md when prompt is blank', async () => {
  const engine = new Engine();
  engine.work = mkdtempSync(join(tmpdir(), 'marvin-test-'));
  engine.config = mockConfig({
    'my-agent': { enabled: true, model: 'openai/gpt-4o-mini', channels: {} },
  });

  const cmd = new TasksCommand(engine, []);
  answers = ['', 'empty-task', '60'];
  taskPromptSnippet = '';
  await cmd.execAdd();

  expect(existsSync(join(engine.work, 'tasks', 'empty-task', 'TASK.md'))).toBe(false);
  expect(engine.config.tasks!['empty-task']).toEqual({
    enabled: true,
    agent: 'my-agent',
    schedule: 60,
    continuous: false,
  });
});

test('tasks add persists task without extra fields', async () => {
  const engine = new Engine();
  engine.work = mkdtempSync(join(tmpdir(), 'marvin-test-'));
  engine.config = mockConfig({
    'my-agent': { enabled: true, model: 'openai/gpt-4o-mini', channels: {} },
  });

  const cmd = new TasksCommand(engine, []);
  answers = ['', 'post-task', '60'];
  taskPromptSnippet = 'write a post';
  await cmd.execAdd();

  expect(engine.config.tasks!['post-task']).toEqual({
    enabled: true,
    agent: 'my-agent',
    schedule: 60,
    continuous: false,
  });
});

test('tasks add persists continuous when the prompt is accepted', async () => {
  const engine = new Engine();
  engine.work = mkdtempSync(join(tmpdir(), 'marvin-test-'));
  engine.config = mockConfig({
    'my-agent': { enabled: true, model: 'openai/gpt-4o-mini', channels: {} },
  });

  const cmd = new TasksCommand(engine, []);
  answers = ['', 'cont-task', '60', 'y'];
  taskPromptSnippet = 'keep going';
  await cmd.execAdd();

  expect(engine.config.tasks!['cont-task']).toEqual({
    enabled: true,
    agent: 'my-agent',
    schedule: 60,
    continuous: true,
  });
});

test('tasks add persists non-default run limits only', async () => {
  const engine = new Engine();
  engine.work = mkdtempSync(join(tmpdir(), 'marvin-test-'));
  engine.config = mockConfig({
    'my-agent': { enabled: true, model: 'openai/gpt-4o-mini', channels: {} },
  });

  const cmd = new TasksCommand(engine, []);
  // agent, name, schedule, continuous, maxSteps, runTimeoutSec, minContentChars
  answers = ['', 'limited-task', '60', '', '5', '120', '500'];
  taskPromptSnippet = 'write something';
  await cmd.execAdd();

  expect(engine.config.tasks!['limited-task']).toEqual({
    enabled: true,
    agent: 'my-agent',
    schedule: 60,
    continuous: false,
    maxSteps: 5,
    runTimeoutMs: 120_000,
    minContentChars: 500,
  });
});

test('tasks add rejects a schedule below the minimum', async () => {
  const engine = new Engine();
  engine.work = mkdtempSync(join(tmpdir(), 'marvin-test-'));
  engine.config = mockConfig({
    'my-agent': { enabled: true, model: 'openai/gpt-4o-mini', channels: {} },
  });

  const { lines, restore } = captureLogger();
  try {
    const cmd = new TasksCommand(engine, []);
    answers = ['', 'bad-task', '0'];
    taskPromptSnippet = 'never scheduled';
    await cmd.execAdd();

    expect(engine.config.tasks!['bad-task']).toBeUndefined();
    expect(existsSync(join(engine.work, 'tasks', 'bad-task'))).toBe(false);
    expect(lines.join('\n')).toContain('invalid schedule');
  } finally {
    restore();
  }
});

test('tasks list prints the schedule in seconds', async () => {
  const engine = new Engine();
  engine.work = mkdtempSync(join(tmpdir(), 'marvin-test-'));
  engine.config = mockConfig(
    { 'my-agent': { enabled: true, model: 'openai/gpt-4o-mini', channels: {} } },
    { hourly: { enabled: true, agent: 'my-agent', schedule: 3600 } },
  );

  const { lines, restore } = captureLogger();
  try {
    await new TasksCommand(engine, ['list']).exec();
    expect(lines.join('\n')).toContain('- hourly (agent: my-agent, enabled: true, schedule: 3600s)');
  } finally {
    restore();
  }
});

test('tasks add omits default run limits', async () => {
  const engine = new Engine();
  engine.work = mkdtempSync(join(tmpdir(), 'marvin-test-'));
  engine.config = mockConfig({
    'my-agent': { enabled: true, model: 'openai/gpt-4o-mini', channels: {} },
  });

  const cmd = new TasksCommand(engine, []);
  answers = ['', 'plain-task', '60', '', '', '', ''];
  taskPromptSnippet = 'write something';
  await cmd.execAdd();

  expect(engine.config.tasks!['plain-task']).toEqual({
    enabled: true,
    agent: 'my-agent',
    schedule: 60,
    continuous: false,
  });
});

// ==================== tasks edit ====================

test('tasks edit updates every field and converts the duration pickers', async () => {
  const engine = new Engine();
  engine.work = mkdtempSync(join(tmpdir(), 'marvin-test-'));
  engine.config = mockConfig(
    {
      'a1': { enabled: true, model: 'openai/gpt-4o-mini', channels: {} },
      'a2': { enabled: true, model: 'openai/gpt-4o-mini', channels: {} },
    },
    { 'my-task': { enabled: true, agent: 'a1', schedule: 3600, continuous: false } },
  );

  const ppath = join(engine.work, 'tasks', 'my-task', 'TASK.md');
  taskPromptSnippet = 'new prompt';

  const cmd = new TasksCommand(engine, ['edit', 'my-task']);
  // agent, schedule unit/value, enabled, continuous, maxSteps,
  // timeout unit/value, minContentChars
  answers = ['a2', 'h', '2', '', '', '5', 'm', '15', '500'];
  await cmd.execEdit();

  expect(engine.config.tasks!['my-task']).toEqual({
    enabled: true,
    agent: 'a2',
    schedule: 7200,
    continuous: false,
    maxSteps: 5,
    runTimeoutMs: 900_000,
    minContentChars: 500,
  });

  // the prompt was rewritten with the editor text
  expect(readFileSync(ppath, 'utf8').trim()).toBe('new prompt');

  // persisted to marvin.json
  const saved = JSON.parse(readFileSync(join(engine.work, 'marvin.json'), 'utf8')) as Config;
  expect(saved.tasks['my-task']).toEqual(engine.config.tasks!['my-task']!);

  rmSync(engine.work, { recursive: true, force: true });
});

test('tasks edit keeps the stored values when every prompt is accepted', async () => {
  const engine = new Engine();
  engine.work = mkdtempSync(join(tmpdir(), 'marvin-test-'));
  const current = {
    enabled: true,
    agent: 'a1',
    schedule: 5400,
    continuous: true,
    maxSteps: 7,
    runTimeoutMs: 120_000,
    minContentChars: 3,
  };
  engine.config = mockConfig(
    { 'a1': { enabled: true, model: 'openai/gpt-4o-mini', channels: {} } },
    { 'my-task': { ...current } },
  );

  const ppath = join(engine.work, 'tasks', 'my-task', 'TASK.md');
  mkdirSync(join(engine.work, 'tasks', 'my-task'), { recursive: true });
  writeFileSync(ppath, 'keep me\n');
  taskPromptSnippet = 'keep me';

  // agent, schedule unit/value, enabled, continuous, maxSteps,
  // timeout unit/value, minContentChars (5400s = 90m, 120000ms = 2m)
  answers = ['a1', '', '90', '', '', '7', '', '2', '3'];
  await new TasksCommand(engine, ['edit', 'my-task']).execEdit();

  // no rounding drift, and the prompt file is untouched
  expect(engine.config.tasks!['my-task']).toEqual(current);
  expect(readFileSync(ppath, 'utf8')).toBe('keep me\n');

  rmSync(engine.work, { recursive: true, force: true });
});

test('tasks edit clears run limits set back to their defaults', async () => {
  const engine = new Engine();
  engine.work = mkdtempSync(join(tmpdir(), 'marvin-test-'));
  engine.config = mockConfig(
    { 'a1': { enabled: true, model: 'openai/gpt-4o-mini', channels: {} } },
    {
      'my-task': {
        enabled: true,
        agent: 'a1',
        schedule: 3600,
        continuous: false,
        maxSteps: 5,
        runTimeoutMs: 900_000,
        minContentChars: 500,
      },
    },
  );

  // agent, schedule unit/value, enabled, continuous, maxSteps,
  // timeout unit/value, minContentChars (20 steps and 30 minutes are defaults)
  answers = ['a1', '', '1', '', '', '20', '', '30', '0'];
  await new TasksCommand(engine, ['edit', 'my-task']).execEdit();

  expect(engine.config.tasks!['my-task']).toEqual({
    enabled: true,
    agent: 'a1',
    schedule: 3600,
    continuous: false,
  });

  rmSync(engine.work, { recursive: true, force: true });
});

test('tasks edit reschedules the task when the engine is running', async () => {
  const engine = new Engine();
  engine.state = 'exec';
  engine.work = mkdtempSync(join(tmpdir(), 'marvin-test-'));
  engine.config = mockConfig(
    { 'a1': { enabled: true, model: 'openai/gpt-4o-mini', channels: {} } },
    { 'my-task': { enabled: true, agent: 'a1', schedule: 60 } },
  );
  engine.agents['a1'] = new Agent(engine, {
    id: 'a1',
    enabled: true,
    identity: '',
    channels: {},
    model: {} as never,
  });

  mkdirSync(join(engine.work, 'tasks', 'my-task'), { recursive: true });
  writeFileSync(join(engine.work, 'tasks', 'my-task', 'TASK.md'), 'run\n');
  taskPromptSnippet = 'run';

  answers = ['a1', '', '1', '', '', '20', '', '30', '0'];
  await new TasksCommand(engine, ['edit', 'my-task']).execEdit();

  expect(engine.tasks['my-task']).toBeDefined();
  expect(engine.tasks['my-task']!.timeout).not.toBeNull();

  clearTimeout(engine.tasks['my-task']!.timeout!);
  rmSync(engine.work, { recursive: true, force: true });
});

test('tasks edit refuses an unknown task', async () => {
  const engine = new Engine();
  engine.work = mkdtempSync(join(tmpdir(), 'marvin-test-'));
  const tasks = { 'my-task': { enabled: true, agent: 'a1', schedule: 60 } };
  engine.config = mockConfig(
    { 'a1': { enabled: true, model: 'openai/gpt-4o-mini', channels: {} } },
    tasks,
  );

  answers = [];
  await new TasksCommand(engine, ['edit', 'ghost']).execEdit();

  expect(engine.config.tasks).toEqual(tasks);
  rmSync(engine.work, { recursive: true, force: true });
});

// ==================== tasks drop ====================

test('tasks drop removes the config entry and the saved prompt', async () => {
  const engine = new Engine();
  engine.work = mkdtempSync(join(tmpdir(), 'marvin-test-'));
  engine.config = mockConfig(
    { 'a1': { enabled: true, model: 'openai/gpt-4o-mini', channels: {} } },
    { 'my-task': { enabled: true, agent: 'a1', schedule: 60 } },
  );

  mkdirSync(join(engine.work, 'tasks', 'my-task'), { recursive: true });
  writeFileSync(join(engine.work, 'tasks', 'my-task', 'TASK.md'), 'run\n');

  answers = ['y'];
  await new TasksCommand(engine, ['drop', 'my-task']).execDrop();

  expect(engine.config.tasks!['my-task']).toBeUndefined();
  expect(existsSync(join(engine.work, 'tasks', 'my-task'))).toBe(false);

  const saved = JSON.parse(readFileSync(join(engine.work, 'marvin.json'), 'utf8')) as Config;
  expect(saved.tasks['my-task']).toBeUndefined();

  rmSync(engine.work, { recursive: true, force: true });
});

test('tasks drop exits without changes when cancelled', async () => {
  const engine = new Engine();
  engine.work = mkdtempSync(join(tmpdir(), 'marvin-test-'));
  engine.config = mockConfig(
    { 'a1': { enabled: true, model: 'openai/gpt-4o-mini', channels: {} } },
    { 'my-task': { enabled: true, agent: 'a1', schedule: 60 } },
  );

  // picked from the dropdown and passed as the task name
  answers = ['cancel'];
  await new TasksCommand(engine, ['drop']).execDrop();
  await new TasksCommand(engine, ['drop', 'quit']).execDrop();

  expect(engine.config.tasks!['my-task']).toBeDefined();
  rmSync(engine.work, { recursive: true, force: true });
});

test('tasks drop stops the runtime task when the engine is running', async () => {
  const engine = new Engine();
  engine.state = 'exec';
  engine.work = mkdtempSync(join(tmpdir(), 'marvin-test-'));
  engine.config = mockConfig(
    { 'a1': { enabled: true, model: 'openai/gpt-4o-mini', channels: {} } },
    { 'my-task': { enabled: true, agent: 'a1', schedule: 60, input: 'run' } },
  );
  engine.agents['a1'] = new Agent(engine, {
    id: 'a1',
    enabled: true,
    identity: '',
    channels: {},
    model: {} as never,
  });
  engine.postTask('my-task', engine.config.tasks!['my-task']!);
  expect(engine.tasks['my-task']).toBeDefined();

  answers = ['y'];
  await new TasksCommand(engine, ['drop', 'my-task']).execDrop();

  expect(engine.tasks['my-task']).toBeUndefined();
  expect(engine.config.tasks!['my-task']).toBeUndefined();
  rmSync(engine.work, { recursive: true, force: true });
});

test('tasks help lists edit and drop', async () => {
  const { lines, restore } = captureLogger();
  try {
    await new TasksCommand(new Engine(), ['help']).exec();
    const out = lines.join('\n');
    expect(out).toContain('edit');
    expect(out).toContain('drop');
  } finally {
    restore();
  }
});
