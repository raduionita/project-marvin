import { FSWatcher, watch } from 'node:fs';
import { System } from '../types.js';
import { join } from 'node:path';
import logger from '../logger.js';

export default class WatchSystem extends System {
  watchers: FSWatcher[] = [];

  async load(): Promise<void> {
    logger.debug('[WatchSystem.load]');

    // watch the workspace directory, not the file: an atomic editor save
    // replaces the inode, which silently orphans a watcher bound to the file
    const dir = this.engine.work;
    const file = join(dir, 'marvin.json');
    try {
      const watcher = watch(dir, (eventType, filename) => {
        if (filename && filename !== 'marvin.json') return;
        if (eventType === 'change' || eventType === 'rename') {
          this.handleChange(filename || 'marvin.json');
        } else {
          logger.debug('[WatchSystem.load]', `eventType=${eventType} filename=${filename}`);
        }
      });
      watcher.on('error', this.handleError.bind(this));
      logger.debug('[WatchSystem.load]', `watching ${file}`);
      this.watchers.push(watcher);
    } catch (err) {
      logger.error('[WatchSystem.load]', 'error:', err);
    }
  }

  async drop(): Promise<void> {
    logger.debug('[WatchSystem.drop]');
    for (const watcher of this.watchers) {
      watcher.close();
    }
    this.watchers = [];
  }

  // health probe for the engine monitor: at least one watcher must be alive
  ping(): boolean {
    return this.watchers.length > 0;
  }

  // debounce + serialization live in the engine, so every writer
  // (tasks add, manual edits, atomic saves) shares one reload path
  handleChange(filename?: string) {
    logger.debug('[WatchSystem.handleChange]', `changed: ${filename}`);
    this.engine.requestReload();
  }

  handleError(err: Error) {
    logger.error('[WatchSystem.handleError]', err);
  }
}
