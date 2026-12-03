import { test, expect } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import Engine from '../engine.js';
import ConfigReadTool from './config_read.js';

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
  settings: { name: 'marvin', host: '127.0.0.1', port: 7331, logLevel: 'info', apiToken: 'super-secret' },
  models: { llm: { enabled: true, provider: 'openai', model: 'gpt-4o-mini', apiKey: 'sk-123' } },
  agents: {},
  channels: { slack: { enabled: true, botToken: 'xoxb-123' } },
};

test('configRead tool metadata', () => {
  const { engine, home } = mockEngine(sample);
  const tool = new ConfigReadTool(engine);
  expect(tool.meta.function.name).toBe('config_read');
  expect(tool.meta.group).toBe('engine');
  cleanup(home);
});

test('configRead reads the whole config with secrets redacted', async () => {
  const { engine, home } = mockEngine(sample);
  const tool = new ConfigReadTool(engine);

  const result: { [key: string]: any } = await tool.call({});

  expect(result.path).toBe(join(home, 'marvin.json'));
  expect(result.config.settings.port).toBe(7331);
  expect(result.config.models.llm.provider).toBe('openai');
  // secrets never reach the model
  expect(result.config.settings.apiToken).toBe('***redacted***');
  expect(result.config.models.llm.apiKey).toBe('***redacted***');
  expect(result.config.channels.slack.botToken).toBe('***redacted***');
  cleanup(home);
});

test('configRead reads a dotted key', async () => {
  const { engine, home } = mockEngine(sample);
  const tool = new ConfigReadTool(engine);

  const result = await tool.call({ key: 'models.llm.model' });
  expect(result.value).toBe('gpt-4o-mini');

  const missing = await tool.call({ key: 'agents.foo.bar' });
  expect(missing.value).toBeNull();
  cleanup(home);
});

test('configRead never mutates the live engine config', async () => {
  const { engine, home } = mockEngine(sample);
  engine.config = JSON.parse(JSON.stringify(sample));
  const before = JSON.stringify(engine.config);
  const tool = new ConfigReadTool(engine);

  const result: { [key: string]: any } = await tool.call({});
  result.config.settings.name = 'mutated';

  expect(JSON.stringify(engine.config)).toBe(before);
  cleanup(home);
});

test('configRead reports an error when marvin.json is missing', async () => {
  const { engine, home } = mockEngine(sample);
  rmSync(join(home, 'marvin.json'));
  const tool = new ConfigReadTool(engine);

  const result = await tool.call({});
  expect(result.config).toBeUndefined();
  expect(result.error).toContain('could not read config');
  cleanup(home);
});
