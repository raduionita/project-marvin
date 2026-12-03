import { readFileSync, writeFileSync } from 'fs';
import { Tool, ToolMeta } from '../types.js';
import { safeJoin, setByPath } from '../helpers/index.js';
import logger from '../logger.js';

// toggle an agent or task at runtime. task toggles also start/stop the timer,
// so `enabled` means the same thing as it does in the config.
export default class StateWriteTool extends Tool {
  public meta: ToolMeta = {
    type: 'function',
    group: 'engine',
    function: {
      name: 'state_write',
      description: 'Enable or disable an agent or task at runtime (persisted to marvin.json).',
      parameters: {
        type: 'object',
        properties: {
          area: {
            type: 'string',
            description: '"agents" or "tasks"',
          },
          id: {
            type: 'string',
            description: 'Agent or task id',
          },
          enabled: {
            type: 'boolean',
            description: 'true to enable, false to disable',
          },
        },
        required: ['area', 'id', 'enabled'],
      }
    },
  }

  public async call(args: { area?: string; id?: string; enabled?: boolean }) {
    logger.debug('[StateWriteTool.call]', Object.keys(args || {}));

    const area = args?.area;
    const id = (args?.id || '').trim();
    const enabled = args?.enabled;

    if (area !== 'agents' && area !== 'tasks') {
      return { error: `state_write: unknown area "${area}", use agents or tasks` };
    }
    if (!id) {
      return { error: 'state_write: an "id" is required' };
    }
    if (typeof enabled !== 'boolean') {
      return { error: 'state_write: "enabled" must be true or false' };
    }

    const target = area === 'tasks'
      ? this.engine.tasks[id]
      : this.engine.agents[id];
    if (!target) {
      return { error: `state_write: ${area.slice(0, -1)} "${id}" not found` };
    }

    // apply live
    if (area === 'tasks') {
      const task = target as typeof this.engine.tasks[string];
      task.enabled = enabled;
      if (task.timeout) {
        clearTimeout(task.timeout);
        task.timeout = null;
      }
      if (enabled && this.engine.state === 'exec') {
        task.timeout = setTimeout(this.engine.execTask.bind(this.engine), task.schedule, task.id);
      }
    } else {
      (target as typeof this.engine.agents[string]).enabled = enabled;
    }

    // persist
    const path = safeJoin(this.engine.work, 'marvin.json');
    let config: Record<string, any>;
    try {
      config = JSON.parse(readFileSync(path, 'utf-8'));
    } catch (err) {
      return { error: `state_write: could not read config: ${(err as Error).message}` };
    }

    if (!setByPath(config, `${area}.${id}.enabled`, enabled)) {
      return { error: `state_write: invalid path "${area}.${id}.enabled"` };
    }

    try {
      writeFileSync(path, JSON.stringify(config, null, 2) + '\n', 'utf-8');
    } catch (err) {
      return { error: `state_write: could not write config: ${(err as Error).message}` };
    }

    logger.info('[StateWriteTool.call]', `${area}.${id}.enabled = ${enabled}`);

    return { path, ok: true, area, id, enabled };
  }
}
