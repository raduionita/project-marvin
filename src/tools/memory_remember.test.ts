import { test, expect } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import Engine from '../engine.js';
import { Agent } from '../agent.js';
import RememberTool from './memory_remember.js';
import { safeJoin } from '../helpers/index.js';

function mockEngine(): { engine: Engine; home: string } {
  const home = mkdtempSync(join(tmpdir(), 'marvin-home-'));
  const engine = new Engine();
  engine.work = home;
  return { engine, home };
}

function mockAgent(engine: Engine): Agent {
  return new Agent(engine, { id: 'test-agent' });
}

function cleanup(home: string) {
  rmSync(home, { recursive: true, force: true });
}

function readJson(home: string, agentId: string): { timestamp: number; note: string }[] {
  return JSON.parse(readFileSync(safeJoin(home, 'agents', agentId, 'memories.json')!, 'utf-8'));
}

test('memory_remember tool metadata', () => {
  const { engine } = mockEngine();
  const tool = new RememberTool(engine);
  expect(tool.meta.function.name).toBe('memory_remember');
  expect(tool.meta.function.parameters.required).toContain('content');
  cleanup(engine.work);
});

test('memory_remember saves a note with a timestamp', async () => {
  const { engine, home } = mockEngine();
  const tool = new RememberTool(engine);
  const agent = mockAgent(engine);

  const before = Date.now();
  const saved = await tool.call({ content: 'Prefers concise answers' }, agent);
  expect(saved.error).toBeUndefined();

  const file = safeJoin(home, 'agents', 'test-agent', 'memories.json')!;
  expect(existsSync(file)).toBe(true);
  const entries = readJson(home, 'test-agent');
  expect(entries.length).toBe(1);
  expect(entries[0]!.note).toBe('Prefers concise answers');
  expect(entries[0]!.timestamp >= before).toBe(true);
  cleanup(home);
});

test('memory_remember scopes notes to the calling agent', async () => {
  const { engine, home } = mockEngine();
  const tool = new RememberTool(engine);
  const alice = new Agent(engine, { id: 'alice' });
  const bob = new Agent(engine, { id: 'bob' });

  await tool.call({ content: 'alice note' }, alice);

  expect(existsSync(safeJoin(home, 'agents', 'alice', 'memories.json')!)).toBe(true);
  expect(existsSync(safeJoin(home, 'agents', 'bob', 'memories.json')!)).toBe(false);
  cleanup(home);
});

test('memory_remember keeps only the last 10 notes', async () => {
  const { engine, home } = mockEngine();
  const tool = new RememberTool(engine);
  const agent = mockAgent(engine);

  for (let i = 0; i < 12; i++) {
    await tool.call({ content: `note ${i}` }, agent);
  }

  const entries = readJson(home, 'test-agent');
  expect(entries.length).toBe(10);
  expect(entries[0]!.note).toBe('note 2');
  expect(entries[9]!.note).toBe('note 11');
  cleanup(home);
});

test('memory_remember without an agent context falls back to the orchestrator', async () => {
  const { engine, home } = mockEngine();
  const tool = new RememberTool(engine);

  await tool.call({ content: 'orchestrator note' });

  expect(existsSync(safeJoin(home, 'agents', 'marvin', 'memories.json')!)).toBe(true);
  cleanup(home);
});

test('memory_remember requires content', async () => {
  const { engine, home } = mockEngine();
  const tool = new RememberTool(engine);
  const agent = mockAgent(engine);

  expect((await tool.call({}, agent)).error).toBe('memory: no content provided for memory_remember');
  expect((await tool.call({ content: '  ' }, agent)).error).toBe('memory: no content provided for memory_remember');
  cleanup(home);
});
