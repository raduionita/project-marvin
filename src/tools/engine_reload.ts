import { Tool, ToolMeta } from '../types.js';
import * as constants from '../constants.js';
import logger from '../logger.js';

// reload = drop + exec. deferred so the tool result (and the Slack reply that
// carries it) is delivered before the engine tears itself down.
export default class EngineReloadTool extends Tool {
  public meta: ToolMeta = {
    type: 'function',
    group: 'marvin',
    function: {
      name: 'engine_reload',
      description: `Reload the engine (drop + exec) in ${constants.RELOAD_DEFER_MS / 1000}s.`,
      parameters: {
        type: 'object',
        properties: {},
        required: [],
      }
    },
  }

  private pending: ReturnType<typeof setTimeout> | null = null;

  public async call() {
    logger.debug('[EngineReloadTool.call]', 'pending:', this.pending !== null);

    if (this.pending) {
      return { ok: true, scheduled: false, alreadyPending: true };
    }

    this.pending = setTimeout(async () => {
      this.pending = null;
      try {
        logger.info('[EngineReloadTool.call]', 'reloading engine');
        await this.engine.execReload();
      } catch (err) {
        logger.error('[EngineReloadTool.call]', 'reload failed:', err);
      }
    }, constants.RELOAD_DEFER_MS);

    logger.info('[EngineReloadTool.call]', `reload scheduled in ${constants.RELOAD_DEFER_MS}ms`);
    return { ok: true, scheduled: true, in: constants.RELOAD_DEFER_MS };
  }
}
