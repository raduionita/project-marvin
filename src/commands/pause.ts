import { Command } from '../types';
import logger from '../logger.js';

// `marvin pause` stops scheduling new task runs (in-flight runs finish)
export default class PauseCommand extends Command {
  async exec() {
    logger.debug('[PauseCommand.exec]');

    if (this.engine.pause()) {
      logger.info('tasks paused (run "marvin resume" to continue)');
    } else {
      logger.warn('[PauseCommand.exec]', 'engine is not running or tasks are already paused');
    }
  }
}
