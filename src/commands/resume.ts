import { Command } from '../types';
import logger from '../logger.js';

// `marvin resume` resumes task scheduling after a pause
export default class ResumeCommand extends Command {
  async exec() {
    logger.debug('[ResumeCommand.exec]');

    if (this.engine.resume()) {
      logger.info('tasks resumed');
    } else {
      logger.warn('[ResumeCommand.exec]', 'engine is not running or tasks are not paused');
    }
  }
}
