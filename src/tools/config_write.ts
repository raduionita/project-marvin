import { readFileSync, writeFileSync } from 'fs';
import { Tool, ToolMeta } from '../types.js';
import { isSecretKey, parseValue, safeJoin, setByPath } from '../helpers/index.js';
import logger from '../logger.js';

// top-level config sections a prompt may write to. credentials live under
// models/channels but their leaf keys are blocked by isSecretKey below.
const ALLOWED_ROOTS = ['settings', 'agents', 'tasks', 'models', 'channels', 'mcps'];

export default class ConfigWriteTool extends Tool {
  public meta: ToolMeta = {
    type: 'function',
    group: 'marvin',
    function: {
      name: 'config_write',
      description: 'Write one value into the Marvin config (persisted to marvin.json).',
      parameters: {
        type: 'object',
        properties: {
          key: {
            type: 'string',
            description: 'Dotted path into the config, e.g. "tasks.daily.schedule"',
          },
          value: {
            type: 'string',
            description: 'New value (JSON-parsed, falls back to string)',
          },
        },
        required: ['key', 'value'],
      }
    },
  }

  public async call(args: { key?: string; value?: any }) {
    logger.debug('[ConfigWriteTool.call]', Object.keys(args || {}));

    const key = (args?.key || '').trim();
    if (!key) {
      return { error: 'config_write: a "key" is required' };
    }
    if (args?.value === undefined) {
      return { error: 'config_write: a "value" is required' };
    }

    const parts = key.split('.');
    if (parts.some((part) => !part || part === '..')) {
      return { error: `config_write: invalid key "${key}"` };
    }
    if (!ALLOWED_ROOTS.includes(parts[0]!)) {
      return { error: `config_write: unknown config section "${parts[0]}", use ${ALLOWED_ROOTS.join(', ')}` };
    }
    if (parts.some((part) => isSecretKey(part))) {
      return { error: `config_write: refusing to write secret "${key}"` };
    }

    const path = safeJoin(this.engine.work, 'marvin.json');

    let config: Record<string, any>;
    try {
      config = JSON.parse(readFileSync(path, 'utf-8'));
    } catch (err) {
      return { error: `config_write: could not read config: ${(err as Error).message}` };
    }

    const value = parseValue(args.value);
    if (!setByPath(config, key, value)) {
      return { error: `config_write: invalid key "${key}"` };
    }

    try {
      writeFileSync(path, JSON.stringify(config, null, 2) + '\n', 'utf-8');
    } catch (err) {
      return { error: `config_write: could not write config: ${(err as Error).message}` };
    }

    // keep the live config in sync without replacing it: the engine's copy
    // holds merged defaults that the on-disk file does not
    setByPath(this.engine.config as unknown as Record<string, any>, key, value);
    logger.info('[ConfigWriteTool.call]', `updated ${key}`);

    return { path, ok: true, key, value };
  }
}
