
import type Engine from '../engine.js';
import { Command } from '../types.js';
import { setLoggerMode, addDefaultOutput, createFileSink } from '../logger.js';
import { readlinkSync, realpathSync } from 'fs';
import { join, resolve } from 'path';
import logger from '../logger.js';

function samePath(left: string, right: string): boolean {
  if (resolve(left) === resolve(right)) return true;

  // /proc/self/fd entries are symlinks; compare the real files too so an
  // install dir reached through another symlink is still recognized
  try {
    return realpathSync(left) === realpathSync(right);
  } catch {
    return false;
  }
}

// true when a stdio target (e.g. `/proc/self/fd/1`) already points at the log
export function isLogFileTarget(target: string | undefined, logPath: string): boolean {
  if (!target) return false;
  return samePath(target, logPath);
}

// the installed systemd unit used to append stdout/stderr to marvin.log while
// the app also teed its own logs there, so every line was written twice. when
// stdio already targets the log file, skip the in-app sink and let the
// supervisor own the file. `fdDir` is injectable for tests.
export function stdioPointsTo(logPath: string, fdDir = '/proc/self/fd'): boolean {
  for (const fd of [1, 2]) {
    try {
      if (isLogFileTarget(readlinkSync(join(fdDir, String(fd))), logPath)) {
        return true;
      }
    } catch {
      // no /proc (macOS/Windows) or the fd is closed
    }
  }
  return false;
}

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
    // console/journal output only. a stale systemd unit that appends stdout to
    // the same file would duplicate every line, so detect that and skip the
    // sink; refreshing the unit (`marvin enable`) restores in-app rotation.
    if (this.engine.config.settings.logFile !== false) {
      const logPath = join(this.engine.work, 'logs', 'marvin.log');
      if (stdioPointsTo(logPath)) {
        logger.warn('[ServeCommand.exec]', `stdio already writes to ${logPath}; skipping the in-app file sink to avoid duplicate log lines (run "marvin enable" to refresh marvin.service)`);
      } else {
        addDefaultOutput(createFileSink({ path: logPath }));
      }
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
