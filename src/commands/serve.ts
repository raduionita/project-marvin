
import type Engine from '../engine.js';
import { Command } from '../types.js';
import { setLoggerMode, addDefaultOutput, createFileSink } from '../logger.js';
import { join } from 'path';
import logger from '../logger.js';

// `marvin serve [help]`
export default class ServeCommand extends Command {
  constructor(engine: Engine, args: string[], deamon: boolean = true) {
    super(engine, args, deamon);
  }

  // load the app/server and its internal systems
  async exec() {
    // daemon output: prefix every line with [LEVEL], keep [ClassName.method]
    // tags, and timestamp console/journal lines like the log file, so
    // `marvin.log` and `journalctl -u marvin` read
    // `[2026-12-03T15:42:43.660Z] [INF] [SlackChannel.onConnected] connected!`
    setLoggerMode({ prefix: true, stripTags: false, timestamp: true });

    // tee console output into ~/.marvin/logs/marvin.log (rotated in place,
    // so the file never grows without bound). settings.logFile === false keeps
    // console/journal output only.
    if (this.engine.config.settings.logFile !== false) {
      addDefaultOutput(createFileSink({ path: join(this.engine.work, 'logs', 'marvin.log') }));
    }

    logger.debug('[ServeCommand.exec]');
    await this.engine.exec();
  }

  // will drop all the resources from the engine
  async drop() {
    logger.debug('[ServeCommand.drop]', 'was', this.engine.state);
    await this.engine.drop();
  }
}
