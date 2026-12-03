import { Command } from '../types';
import { readVersion } from '../helpers/index.js';
import logger from '../logger.js';

// `marvin version` prints the current version
export default class VersionCommand extends Command {
  async exec() {
    logger.debug('[VersionCommand.exec]');
    logger.info('mArvIn version:', readVersion(this.engine.root));
  }
}
