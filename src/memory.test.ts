import { test, expect } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import Engine from './engine.js';
import { loadMemories, loadMemory, saveMemory } from './memory.js';
import { safeJoin } from './helpers/index.js';

function mockEngine(): Engine {
  const engine = new Engine();
  engine.work = mkdtempSync(join(tmpdir(), 'marvin-memory-'));
  return engine;
}

test('saveMemory rejects empty notes', () => {
  const engine = mockEngine();
  const result = saveMemory(engine, 'a', '  ');
  expect('error' in result && result.error).toBe('memory: no content provided for memory_remember');
  rmSync(engine.work, { recursive: true, force: true });
});

test('loadMemories returns [] when no file exists', () => {
  const engine = mockEngine();
  expect(loadMemories(engine, 'ghost')).toEqual([]);
  rmSync(engine.work, { recursive: true, force: true });
});

test('loadMemories recovers from corrupt json', () => {
  const engine = mockEngine();
  const file = safeJoin(engine.work, 'agents', 'a', 'memories.json')!;
  mkdirSync(join(engine.work, 'agents', 'a'), { recursive: true });
  writeFileSync(file, 'not json', 'utf-8');
  expect(loadMemories(engine, 'a')).toEqual([]);
  // next save overwrites the corrupt file
  expect('error' in saveMemory(engine, 'a', 'fresh')).toBe(false);
  expect(loadMemories(engine, 'a').length).toBe(1);
  rmSync(engine.work, { recursive: true, force: true });
});

test('loadMemory formats notes as bullets bounded by maxNotes/maxChars', () => {
  const engine = mockEngine();
  for (let i = 0; i < 3; i++) saveMemory(engine, 'a', `note ${i}`);
  expect(loadMemory(engine, 'a')).toBe('- note 0\n- note 1\n- note 2');
  expect(loadMemory(engine, 'a', 2)).toBe('- note 1\n- note 2');
  expect(loadMemory(engine, 'a', 10, 8).endsWith('...')).toBe(true);
  rmSync(engine.work, { recursive: true, force: true });
});
