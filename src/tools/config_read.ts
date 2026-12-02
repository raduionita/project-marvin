import { readFileSync } from 'fs';
import { Tool, ToolMeta } from '../types.js';
import { getByPath, redactSecrets, safeJoin } from '../helpers/index.js';
import logger from '../logger.js';

// read-only: returns a redacted snapshot, never mutates the live config
export default class ConfigReadTool extends Tool {
  public meta: ToolMeta = {
    type: 'function',
    group: 'marvin',
    function: {
      name: 'config_read',
      description: 'Read the Marvin config (redacted). With a key, read a single dotted path.',
      parameters: {
        type: 'object',
        properties: {
          key: {
            type: 'string',
            description: 'Dotted path into the config, e.g. "settings.name" or "tasks.daily.schedule"',
          },
        },
        required: [],
      }
    },
  }

  public async call(args: { key?: string }) {
    logger.debug('[ConfigReadTool.call]', Object.keys(args || {}));

    const path = safeJoin(this.engine.work, 'marvin.json');

    let config: Record<string, any>;
    try {
      config = JSON.parse(readFileSync(path, 'utf-8'));
    } catch (err) {
      return { error: `config_read: could not read config: ${(err as Error).message}` };
    }

    const key = args?.key;
    if (key) {
      return { key, value: redactSecrets(getByPath(config, key)) ?? null };
    }

    return { path, config: redactSecrets(config) };
  }
}
