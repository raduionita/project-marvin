import { mkdirSync, readFileSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';

import type Engine from './engine.js';
import * as constants from './constants.js';
import { safeJoin } from './helpers/index.js';

// memory storage helpers: per-agent notes in <work>/agents/<agent-id>/memories.json.
// Used by the memory_remember tool and by the agent to build the system-prompt summary.

export interface MemoryEntry {
  timestamp: number;
  note: string;
}

// sanitize an agent id into a safe dir name (no path separators, no dots)
function sanitizeId(agentId: string): string {
  return agentId.trim().replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^[-]+|[-]+$/g, '').toLowerCase();
}

// resolve the memories file: <work>/agents/<agent-id>/memories.json
function memoryFile(engine: Engine, agentId: string): string | undefined {
  const agent = sanitizeId(agentId);
  if (!agent) {
    return undefined;
  }
  return safeJoin(engine.work, constants.AGENTS_FOLDER, agent, constants.MEMORIES_FILE);
}

function readEntries(file: string): MemoryEntry[] {
  try {
    const raw = readFileSync(file, 'utf-8');
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return (parsed as Partial<MemoryEntry>[]).filter(
      (e): e is MemoryEntry => typeof e?.note === 'string' && typeof e?.timestamp === 'number',
    );
  } catch {
    return [];
  }
}

export function saveMemory(engine: Engine, agentId: string, note: string): { path: string } | { error: string } {
  const file = memoryFile(engine, agentId);
  if (!file) {
    return { error: `memory: "${agentId}" is not a valid agent id` };
  }
  const trimmed = note.trim();
  if (!trimmed) {
    return { error: 'memory: no content provided for memory_remember' };
  }
  mkdirSync(dirname(file) || join(engine.work, constants.AGENTS_FOLDER, sanitizeId(agentId)), { recursive: true });
  const entries = readEntries(file);
  entries.push({ timestamp: Date.now(), note: trimmed });
  const kept = entries.slice(-10);
  writeFileSync(file, JSON.stringify(kept, null, 2) + '\n', 'utf-8');
  return { path: file };
}

// load the latest entries for this agent, oldest first, capped at the file size
export function loadMemories(engine: Engine, agentId: string): MemoryEntry[] {
  const file = memoryFile(engine, agentId);
  if (!file) return [];
  return readEntries(file).slice(-10);
}

// build a compact summary of the latest memory notes for this
// agent, used in the system prompt. bounded: at most maxNotes and maxChars.
export function loadMemory(engine: Engine, agentId: string, maxNotes = 10, maxChars = 2048): string {
  const entries = loadMemories(engine, agentId).slice(-maxNotes);
  if (entries.length === 0) return '';

  const summary = entries.map(e => `- ${e.note}`).join('\n');
  if (summary.length > maxChars) {
    return summary.slice(0, maxChars) + '...';
  }
  return summary;
}
