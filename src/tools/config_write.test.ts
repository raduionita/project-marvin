import { test, expect } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import Engine from '../engine.js';
import ConfigWriteTool from './config_write.js';

function mockEngine(config: object): { engine: Engine; home: string } {
  const home = mkdtempSync(join(tmpdir(), 'marvin-home-'));
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, 'marvin.json'), JSON.stringify(config, null, 2));
  const engine = new Engine();
  engine.work = home;
  return { engine, home };
}

function cleanup(home: string) {
  rmSync(home, { recursive: true, force: true });
}

const sample = {
  settings: { name: 'marvin', host: '127.0.0.1', port: 7331, logLevel: 'info' },
  models: { llm: { enabled: true, provider: 'openai', model: 'gpt-4o-mini' } },
  agents: {},
  channels: { slack: { enabled: true } },
};

test('configWrite tool metadata', () => {
  const { engine, home } = mockEngine(sample);
  const tool = new ConfigWriteTool(engine);
  expect(tool.meta.function.name).toBe('config_write');
  cleanup(home);
});

test('configWrite sets a string value and persists it', async () => {
  const { engine, home } = mockEngine(sample);
  const tool = new ConfigWriteTool(engine);

  const result = await tool.call({ key: 'settings.name', value: 'hitchhiker' });

  expect(result.ok).toBe(true);
  expect(JSON.parse(readFileSync(join(home, 'marvin.json'), 'utf-8')).settings.name).toBe('hitchhiker');
  expect(engine.config.settings.name).toBe('hitchhiker');
  // the response is the single value, not the whole config
  expect(result.value).toBe('hitchhiker');
  expect((result as any).config).toBeUndefined();
  cleanup(home);
});

test('configWrite sets a JSON value', async () => {
  const { engine, home } = mockEngine(sample);
  const tool = new ConfigWriteTool(engine);

  await tool.call({ key: 'settings.port', value: '9000' });
  expect(JSON.parse(readFileSync(join(home, 'marvin.json'), 'utf-8')).settings.port).toBe(9000);
  cleanup(home);
});

test('configWrite creates nested keys and keeps live defaults', async () => {
  const { engine, home } = mockEngine(sample);
  // the live config holds merged defaults that the file does not
  engine.config = { ...sample, settings: { ...sample.settings, apiToken: 'changeme' } } as any;
  const tool = new ConfigWriteTool(engine);

  const result = await tool.call({ key: 'agents.monitor.enabled', value: 'true' });

  expect(result.ok).toBe(true);
  const saved = JSON.parse(readFileSync(join(home, 'marvin.json'), 'utf-8'));
  expect(saved.agents.monitor.enabled).toBe(true);
  // in-place sync: the merged default survives
  expect(engine.config.settings.apiToken).toBe('changeme');
  expect((engine.config.agents as any).monitor.enabled).toBe(true);
  cleanup(home);
});

test('configWrite requires a key and a value', async () => {
  const { engine, home } = mockEngine(sample);
  const tool = new ConfigWriteTool(engine);

  const noKey = await tool.call({ value: 'x' });
  expect(noKey.ok).toBeUndefined();
  expect(noKey.error).toContain('key');

  const noValue = await tool.call({ key: 'settings.name' });
  expect(noValue.ok).toBeUndefined();
  expect(noValue.error).toContain('value');
  cleanup(home);
});

test('configWrite rejects secret paths', async () => {
  const { engine, home } = mockEngine(sample);
  const tool = new ConfigWriteTool(engine);

  for (const key of ['settings.apiToken', 'models.llm.apiKey', 'channels.slack.botToken']) {
    const result = await tool.call({ key, value: 'leak' });
    expect(result.ok).toBeUndefined();
    expect(result.error).toContain('secret');
  }

  const saved = JSON.parse(readFileSync(join(home, 'marvin.json'), 'utf-8'));
  expect(saved.settings.apiToken).toBeUndefined();
  cleanup(home);
});

test('configWrite rejects traversal and unknown sections', async () => {
  const { engine, home } = mockEngine(sample);
  const tool = new ConfigWriteTool(engine);

  const traversal = await tool.call({ key: '../../etc/passwd', value: 'x' });
  expect(traversal.ok).toBeUndefined();

  const unknown = await tool.call({ key: 'secrets.foo', value: 'x' });
  expect(unknown.ok).toBeUndefined();
  expect(unknown.error).toContain('unknown config section');

  const empty = await tool.call({ key: 'settings.', value: 'x' });
  expect(empty.ok).toBeUndefined();
  expect(empty.error).toContain('invalid key');
  cleanup(home);
});

test('configWrite reports an error when marvin.json is missing', async () => {
  const { engine, home } = mockEngine(sample);
  rmSync(join(home, 'marvin.json'));
  const tool = new ConfigWriteTool(engine);

  const result = await tool.call({ key: 'settings.name', value: 'x' });
  expect(result.ok).toBeUndefined();
  expect(result.error).toContain('could not read config');
  cleanup(home);
});
