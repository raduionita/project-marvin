import { execSync } from "node:child_process";
import { Command } from "../types";
import logger from '../logger.js';

// `marvin status [help]`
export default class StatusCommand extends Command {
  async exec() {
    logger.debug('[StatusCommand.exec]');

    const cmd = this.args[1];
    switch (cmd) {
      case 'help'   : 
        this.execHelp();
      break;
      default: 
        await this.execStatus();
      break;
    }
  }

  async execHelp() {
    logger.info('usage: marvin status [command]', 'check the daemon status');
    logger.info('commands:');
    logger.info('  help    ', 'show this help');
  }

  async execStatus() {
    logger.debug('[StatusCommand.execStatus]');
    // service status
    try {
      const status = execSync(['systemctl', '--user', 'status', 'marvin'].join(' '), { encoding: 'utf8' }).trim();
      logger.info('service status:', status.trim());
    } catch {
      logger.info('service is not running.');
    }

    // TODO: replace health w/ GET status

    const port = this.engine!.config?.settings?.port || 7331;
    const token = this.engine!.config?.settings?.apiToken || '';

    // daemon state (version, paused, tasks)
    try {
      const url = new URL(`http://localhost:${port}/status`);
      const response = await fetch(url.toString(), {
        method: 'GET',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${token}`,
        },
      });

      if (response.ok) {
        const json = await response.json() as { data?: { state?: string; paused?: boolean; version?: string; tasks?: unknown[] } };
        const data = json.data || {};
        logger.info(`marvin v${data.version || 'unknown'} (${data.state || 'unknown'}${data.paused ? ', paused' : ''}), ${data.tasks?.length || 0} task(s).`);
        return;
      }
      logger.warn(`server responded with ${response.status}.`);
    } catch (err) {
      logger.error('[StatusCommand.execStatus]', `cannot reach server at localhost:${port}.`);
    }

    // health check (unauthenticated fallback)
    try {
      const url = new URL(`http://localhost:${port}/_health`);
      const response = await fetch(url.toString(), {
        method: 'GET',
        headers: { 
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${this.engine!.config.settings.apiToken}`,
        },
      });
      if (response.ok) {
        logger.info(`server is healthy (port ${port}).`);
      } else {
        logger.warn(`server responded with ${response.status}.`);
      }
    } catch (err) {
      logger.error('[StatusCommand.execStatus]', `cannot reach server at localhost:${port}.`);
    }
  }
}
