import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { readdirSync } from 'fs';

import type Engine from '../engine';
import { Command } from '../types.js';
import logger from '../logger.js';

const tdir = join(dirname(fileURLToPath(import.meta.url)));

let commands: string[] = [];

export function listCommands(engine: Engine): string[] {
  if (commands.length) return commands;
  return commands = readdirSync(tdir).filter(f =>
    f !== 'index.ts' &&
    !f.includes('.test.') &&
    !f.includes('.d.') &&
    (engine.isTest || !f.includes('.mock.')) &&
    f.endsWith('.ts')
  ).map(f => f.replace(/\.ts$/, ''));
}

// dynamically load a command module and verify it exports a Command class.
// shared by the CLI (marvin.ts) and the Slack slash-command handler.
export async function loadCommand(name: string): Promise<typeof Command | undefined> {
  const Module = await import(`./${name}.ts`);
  const Class = Module.default;
  return Class && Class.prototype instanceof Command ? Class : undefined;
}

// run a command in-process (used by the engine for internal tasks)
export async function execCommand(engine: Engine, name: string, args: string[] = []): Promise<boolean> {
  const Class = await loadCommand(name);
  if (!Class) {
    logger.warn('[commands.execCommand]', `command not found: ${name}`);
    return false;
  }

  const command = new Class(engine, args);
  try {
    await command.exec();
    return true;
  } finally {
    await command.drop();
  }
}
