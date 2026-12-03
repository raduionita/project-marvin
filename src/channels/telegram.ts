import { Channel, Message, ChannelMeta } from '../types.js';
import logger from '../logger.js';

export default class TelegramChannel extends Channel {
  public meta: ChannelMeta = {
    name: 'telegram',
    arguments: {
      token: '',
    },
  }

  async load() : Promise<void> {
    logger.debug('[TelegramChannel.load]', 'attached', this.engine.config.settings);
  }
  
  async drop() {
    logger.debug('[TelegramChannel.drop]', 'detached');
  }
  
  async sendMessage(message: Message) : Promise<any> {
    logger.debug('[TelegramChannel.sendMessage]', 'submit:', JSON.stringify(message));
    // stub: never posts. returning a failure keeps the task loop from throwing
    // on `reply.ok` and makes the skipped delivery visible in the logs.
    logger.warn('[TelegramChannel.sendMessage]', 'telegram is not implemented, dropping message');
    return { ts: '', ok: false, error: 'telegram channel not implemented' };
  }

  async info(): Promise<{ groups: { [key: string]: string } }> {
    logger.warn('[TelegramChannel.info]', 'telegram is not implemented');
    return { groups: {} };
  }

  async notify(text: string): Promise<boolean> {
    logger.warn('[TelegramChannel.notify]', 'telegram is not implemented, dropping notice:', text.slice(0, 64));
    return false;
  }
}
