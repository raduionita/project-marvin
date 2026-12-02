import { SocketModeClient, LogLevel } from '@slack/socket-mode';
import { WebClient, ChatPostMessageArguments, ChatPostMessageResponse, ViewsPublishResponse,ViewsOpenArguments, ViewsOpenResponse, ViewsUpdateArguments, ViewsPublishArguments} from '@slack/web-api';
import { Channel, Message, ChannelMeta } from '../types.js';
import { Agent } from '../agent.js';
import type Engine from '../engine.js';
import { listCommands, loadCommand } from '../commands/index.js';
import { setDefaultOutput } from '../logger.js';
import * as constants from '../constants.js';
import logger from '../logger.js';
import { readError } from '../helpers/error.js';
import { delay } from '../helpers/index.js';

// commands that mutate/restart the daemon itself (or serve it) and are
// therefore not callable from Slack
export const SLASH_BLOCKED_COMMANDS = ['serve', 'reload', 'disable', 'enable', 'install', 'update', 'uninstall'];

// subcommands that prompt interactively (inquirer) or start a long-lived
// shell; they would hang the daemon from Slack, so they are rejected
export const SLASH_BLOCKED_SUBCOMMANDS = [
  'add', 'edit', 'remove', 'rm', 'delete', 'drop', 'chat', 'use', 'info', 'bind',
  'tools-create', 'tools-edit',
];

export type HandlerParams = { event: { [key: string]: any }, body: Record<string, any>, ack: (response?: Record<string, unknown>) => Promise<void> };

export type SlackResponse = { ts: string; ok: boolean; error: string | undefined; message?: string, channel?: string };

export type SlackConfig = { enabled: boolean, appToken: string, botToken: string };

export interface ISocketModeClient {
  start: () => Promise<any>;
  disconnect: () => Promise<void>;
  emit: (event: string, ...args: unknown[]) => void;
  on: (event: string, handler: (...args: any[]) => any) => void;
}

export interface IWebClient {
  chat: {
    postMessage: (args: ChatPostMessageArguments) => Promise<ChatPostMessageResponse>;
  };
  views?: {
    publish: (args: ViewsPublishArguments) => Promise<ViewsPublishResponse>;
    update: (args: ViewsUpdateArguments) => Promise<ViewsPublishResponse>;
    open: (args: ViewsOpenArguments) => Promise<ViewsOpenResponse>;
  };
  conversations: {
    list: (args?: any) => Promise<any>;
  };
  auth: {
    test: (args?: any) => Promise<any>;
  };
}

export default class SlackChannel extends Channel {
  public meta: ChannelMeta = {
    name: 'slack',
    arguments: {
      appToken: 'xapp-1-yout-app-token-here',
      botToken: 'xbot-1-your-bot-token-here',
    },
  }

  protected socketClient!: ISocketModeClient;
  protected webClient!: IWebClient;

  // the bot's user id, used to strip only the bot's own mention from messages
  protected botId: string = '';

  async load() {
    try {
      const config = this.engine.config.channels.slack as SlackConfig | undefined;
      if (!config) {
        logger.error('[SlackChannel.load]', 'no settings found, skipping');
        return;
      }

      logger.debug('[SlackChannel.load]', JSON.stringify(config).slice(0, 128));

      const appToken = (config?.appToken || process.env.SLACK_APP_TOKEN);
      if (!appToken || !appToken.startsWith('xapp-')) {
        logger.error('[SlackChannel.load]', 'no appToken found, skipping');
        return;
      }

      const botToken = (config?.botToken || process.env.SLACK_BOT_TOKEN);
      if (!botToken || !botToken.startsWith('xoxb-')) {
        logger.error('[SlackChannel.load]', 'no botToken found, skipping');
        return;
      }

      // create web client
      this.webClient = this.newWebClient(botToken);
      // verify the bot token is valid, and capture the bot's user id
      const auth = await this.webClient.auth.test();
      if (!auth.ok || !auth.user_id) {
        logger.error('[SlackChannel.load]', 'bot token invalid:', auth.error);
        return;
      }
    
      // create socket mode client; start() validates the app token via
      // apps.connections.open (Authorization header only) and rejects on
      // unrecoverable auth errors (invalid_auth, ...)
      this.socketClient = this.newSocketClient(appToken);

      this.botId = auth.user_id;

      this.socketClient.on('error', this.onError.bind(this));
      this.socketClient.on('connecting', this.onConnecting.bind(this));
      this.socketClient.on('connected', this.onConnected.bind(this));
      this.socketClient.on('disconnected', this.onDisconnected.bind(this));
      this.socketClient.on('reconnecting', this.onReconnecting.bind(this));

      // route Slack events to Marvin's AI loop
      this.socketClient.on('app_mention', this.onMessage.bind(this));
      // the SocketMode client emits DM messages as "message" with channel_type "im"
      this.socketClient.on('message', this.onSocketMessage.bind(this));
      this.socketClient.on('slash_commands', this.onSlashCommand.bind(this));

      await this.socketClient.start();

      logger.debug('[SlackChannel.load]','channel slack started');
    } catch (err) {
      logger.warn('[SlackChannel.load]', 'error:', (err as Error).message);
    }
  }

  async drop() {
    logger.debug('[SlackChannel.drop]');
    if (this.socketClient) {
      await this.socketClient.disconnect();
      logger.debug('[SlackChannel.drop]','channel slack dropped');
    }
  }

  async info() : Promise<{ groups: { [key: string]: string } }> {
    logger.debug('[SlackChannel.info]');
    const response = await this.webClient.conversations.list({ 
      exclude_archived: true, 
      limit: 100,
    });
    if (!response || !response.ok || !response.channels) {
      logger.error('[SlackChannel.info]', 'error:', response.error);
      return {
        groups: {},
      };
    }
    // id=>name map
    const channels: {[key:string]:string} = {};
    for (const channel of response.channels) {
      const id = channel.id || channel.user || channel.name;
      if (!id) continue;
      channels[id] = channel.name || id;
    }

    return {
      'groups': channels,
    }
  }

  // send a message to Slack, optionally as a thread reply
  // split long markdown into Slack-sized pieces, preferring paragraph then
  // line boundaries before falling back to a hard cut.
  protected static split(content: string, max: number): string[] {
    if (max <= 0 || content.length <= max) return [content];

    const chunks: string[] = [];
    let rest = content;
    while (rest.length > max) {
      const window = rest.slice(0, max);
      let cut = window.lastIndexOf('\n\n');
      if (cut < max / 2) cut = window.lastIndexOf('\n');
      if (cut < max / 2) cut = max;

      chunks.push(rest.slice(0, cut).trimEnd());
      rest = rest.slice(cut).replace(/^\n+/, '');
    }
    if (rest.length > 0) chunks.push(rest);

    return chunks;
  }

  // one postMessage with retries for rate limits and transient failures.
  // (a thrown SDK error carries its HTTP status on `code`)
  protected async postChunk(channel: string, text: string, divider: boolean, thread?: string): Promise<ChatPostMessageResponse> {
    let last: ChatPostMessageResponse | null = null;

    for (let attempt = 0; attempt < constants.SLACK_SEND_RETRIES; attempt++) {
      try {
        last = await this.webClient.chat.postMessage({
          channel,
          thread_ts: thread || undefined,
          // the LLM output is markdown; Slack renders it via the legacy
          // "markdown" block type (headers, bold, links, ...)
          blocks: [
            ...(divider ? [{ type: 'divider' as const }] : []),
            { type: 'markdown', text },
          ],
        });

        if (last.ok || last.error !== 'ratelimited') return last;

        // rate limited: honour Retry-After, else back off 1s, 2s, ...
        const retryAfter = Number((last as { retryAfter?: number }).retryAfter) || 0;
        const wait = retryAfter > 0 ? retryAfter * 1000 : 1000 * 2 ** attempt;
        logger.warn('[SlackChannel.postChunk]', `rate limited, retrying in ${wait}ms`);
        await delay(wait);
      } catch (err) {
        const code = Number((err as { code?: number }).code);
        const retriable = Number.isFinite(code) && code >= 500;
        if (!retriable || attempt === constants.SLACK_SEND_RETRIES - 1) throw err;

        logger.warn('[SlackChannel.postChunk]', `transient failure (${code}), retrying`);
        await delay(1000 * 2 ** attempt);
      }
    }

    return last!;
  }

  public async sendMessage(message: Message) : Promise<SlackResponse> {
    try {
      logger.info('[SlackChannel.sendMessage]', `group=${message.group || '(none)'} thread=${message.thread || '(none)'}`);

      // need web client
      if (!this.webClient) {
        logger.error('[SlackChannel.sendMessage]', 'not attached, skipping submit');
        return { ts: '', ok: false, error: 'web client not attached', message: '(slack not attached)' };
      }

      if (!message.group) {
        logger.warn('[SlackChannel.sendMessage]', 'no channel, skipping submit');
        return { ts: '', ok: false, error: 'no channel provided', message: '(no channel)' };
      }

      // long articles are split into several posts; chunk 1 continues the
      // requested thread, chunks 2..N go under chunk 1
      const chunks = SlackChannel.split(message.content, constants.SLACK_MAX_BLOCK_CHARS);
      let firstTs = '';
      let channelOut = message.group;

      for (let i = 0; i < chunks.length; i++) {
        let halved = 0;

        while (true) {
          const text = chunks[i]!;
          const thread = i === 0 ? message.thread || undefined : firstTs || undefined;
          const response = await this.postChunk(message.group, text, i === 0, thread);

          if (response.ok) {
            if (i === 0) firstTs = response.message?.ts || '';

            // a mismatch between the requested channel and the response is worth a warning
            if (response.channel && response.channel !== message.group) {
              logger.warn('[SlackChannel.sendMessage]', `channel mismatch: expected ${message.group}, got ${response.channel}`);
            }
            channelOut = response.channel || channelOut;
            break;
          }

          // Slack rejects blocks over its size limit even below ours: halve and retry
          if (response.error === 'msg_too_long' && text.length > 1 && halved < 4) {
            const middle = Math.max(1, Math.floor(text.length / 2));
            const boundary = text.lastIndexOf('\n', middle);
            const cut = boundary > 0 ? boundary : middle;

            logger.warn('[SlackChannel.sendMessage]', `message too long (${text.length} chars), splitting`);
            chunks.splice(i, 1, text.slice(0, cut), text.slice(cut));
            halved++;
            continue;
          }

          const hint = this.errorToHint(response.error);
          logger.error('[SlackChannel.sendMessage]', 'response NOT ok:', response.error, hint);
          return { ts: firstTs, ok: false, error: response.error, message: hint || '(slack response not ok)' };
        }
      }

      return {
        ts: firstTs,
        ok: true,
        error: '',
        message: chunks.length > 1 ? `(sent in ${chunks.length} messages)` : '',
        channel: channelOut,
      }
    } catch (err) {
      logger.error('[SlackChannel.sendMessage]', 'failed to send message:', readError(err));
      return { ts: '', ok: false, error: (err as Error).message, message: '(slack sendMessage failed)' };
    }
  }

  // handles both app_mention events and DM messages (via onSocketMessage)
  protected async onMessage({ event, body, ack }: HandlerParams) {
    const thread = event.thread_ts || event.ts || event.event_ts;
    try {
      logger.info('[SlackChannel.onMessage]', `group=${event.channel}, thread=${thread}`); // , 'body=', JSON.stringify(body), 'event=', JSON.stringify(event));

      // extract the actual message text (strip @marvin mention)
      const text = this.cleanText(event.text || '');
      if (!text) {
        logger.warn('[SlackChannel.onMessage]', 'no text content');
        return await ack({ text: '(no text content)' });
      }

      // acknowledge the event
      await ack();

      // find an agent that has slack configured
      const agent = this.findAgent(event.channel);
      if (!agent) {
        logger.error('[SlackChannel.onMessage]', `no agent configured for channel ${event.channel}`);
        const res = await this.sendMessage({ role: 'assistant', content: '(no agent configured to handle this message)', group: event.channel, thread });
        if (!res.ok) logger.warn('[SlackChannel.onMessage]', 'failed to post no-agent reply:', res.error, res.message);
        return;
      }

      const agentId = agent.id;
      const modelId = agent.model?.model;
      const chatId = `slack-${event.channel}-${thread}`;

      logger.debug('[SlackChannel.onMessage]', `processing agent=${agentId} "${text.slice(0, 64)}"`);

      const header = constants.ACK_MESSAGES[Math.floor(Math.random() * constants.ACK_MESSAGES.length)] || `${agentId} is thinking...`;
      const head = await this.sendMessage({ role: 'assistant', content: header, group: event.channel, thread});
      if (!head.ok) {
        logger.warn('[SlackChannel.onMessage]', 'failed to post header:', head.error, head.message);
      }

      // ! process through Marvin's AI loop (executes model calls + tool execution)
      const result = await agent.sendChat(chatId, text);
      if (result.error) {
        logger.error('[SlackChannel.onMessage]', `AI loop failed for agent ${agentId}:`, result.error);
        result.content = `(AI loop error: ${result.error})`;
      }

      // ! reply to user // send the result to the user
      const body = await this.sendMessage({ role: 'assistant', content: result.content || '(no response)', group: event.channel, thread});
      if (!body.ok) {
        logger.warn('[SlackChannel.onMessage]', 'failed to post respose:', body.error, body.message);
      }

      // message footer
      const footer = '**Agent**: `'   + (agentId  || '(none)') + '`\n' +
                     '**Model**: `'   + (modelId  || '(none)') + '`\n' +
                     '**Channel**: `' + (event.channel  || '(none)') + '`\n' +
                     '**Thread**: `'  + (thread || '(none)') + '`\n' + 
                     '**Usage**: `'   + (result.usage  || '(none)') + '`\n';
      const foot = await this.sendMessage({ role: 'assistant', content: footer, group: event.channel, thread});
      if (!foot.ok) {
        logger.warn('[SlackChannel.onMessage]', 'failed to post footer:', foot.error, foot.message);
      }
    } catch (error) {
      logger.error('[SlackChannel.onMessage]', error);
    }
  }

  // execute `/marvin <command> [args...]` from Slack: any command in
  // src/commands/ (except serve & daemon-mutating ones) is dispatched
  // dynamically, its console output is captured and posted back to the channel
  protected async onSlashCommand({ event, body, ack }: HandlerParams) {
    try {
      const text = (body.text || '').trim();
      const parts = text ? text.split(/\s+/) : [];
      const name = parts[0] || 'help';
      const args = parts.slice(1);
      const channelId = body.channel_id || event.channel_id;

      const cmds = listCommands(this.engine).filter(c => !SLASH_BLOCKED_COMMANDS.includes(c));

      // acknowledge immediately (Slack requires ack within ~3s), the result is posted afterwards
      await ack();

      let output = '';
      const sub = args[0] || '';
      if (!cmds.includes(name)) {
        const hint = SLASH_BLOCKED_COMMANDS.includes(name) ? `${name} cannot be run from slack` : `unknown command: ${name}`;
        logger.info('[SlackChannel.onSlashCommand]', hint, '(available:', cmds.join(', '), ')');
        output = `${hint}\navailable commands: ${cmds.join(', ')}`;
      } else if (SLASH_BLOCKED_SUBCOMMANDS.includes(sub)) {
        // interactive subcommands would block the daemon waiting on stdin
        const hint = `${name} ${sub} cannot be run from slack (interactive command)`;
        logger.info('[SlackChannel.onSlashCommand]', hint, '(available:', cmds.join(', '), ')');
        output = `${hint}\navailable commands: ${cmds.join(', ')}`;
      } else {
        output = await this.execCommand(name, args);
        logger.info('[SlackChannel.onSlashCommand]', `command ${name} output:\n${output}`);
      }

      const res = await this.sendMessage({ role: 'assistant', content: output || '(no output)', group: channelId });
      if (!res.ok) {
        logger.warn('[SlackChannel.onSlashCommand]', 'failed to post reply:', res.error, res.message);
      }
    } catch (error) {
      logger.error('[SlackChannel.onSlashCommand]', error);
    }
  }

  // route SocketMode "message" events: DM messages reach onMessage,
  // everything else (bot's own messages, channel messages) is acknowledged & ignored
  protected async onSocketMessage({ event, body, ack }: HandlerParams) {
    try {
      const isBotOwn = event.subtype === 'bot_message' || !!event.bot_id;
      if (event.channel_type !== 'im' || isBotOwn) {
        return await ack({ text: '(ignored)' });
      }
      await this.onMessage({ event, body, ack });
    } catch (error) {
      logger.error('[SlackChannel.onSocketMessage]', error);
    }
  }

  protected async onError(error: Error) {
    // routine transport disconnects (abnormal close 1006, empty message) are
    // expected and handled by the client's auto-reconnect; only surface real errors
    const msg = (error as any)?.original?.message || error.message;
    const code = (error as any)?.code || 0;
    if (!msg) {
      logger.warn('[SlackChannel.onError]', 'websocket disconnected (auto-reconnecting)');
      return;
    }
    logger.error('[SlackChannel.onError]', `code=${code} message=${msg}`);
  }

  protected async onConnecting() {
    logger.debug('[SlackChannel.onConnecting]', 'connecting?');
  }

  protected async onReconnecting() {
    logger.debug('[SlackChannel.onReconnecting]', 'reconnecting?');
  }

  protected async onConnected() {
    logger.info('[SlackChannel.onConnected]', 'connected!');
  }

  protected async onDisconnected(error: Error) {
    logger.warn('[SlackChannel.onDisconnected]', 'disconnected!', readError(error));
  }

// load a command class (shared loader with the CLI), execute it capturing its
// logger output, then drop it. swaps the shared default output for the duration
// of the command so nothing leaks to the global console
  protected async execCommand(name: string, args: string[]): Promise<string> {
    const Class = await loadCommand(name);
    if (!Class) {
      throw new Error(`${name} does not export a Command class`);
    }

    const lines: string[] = [];
    // skip debug chatter, keep everything that would reach the user
    const restore = setDefaultOutput((level, line) => {
      if (level === 'debug') return;
      lines.push(line.map(String).join(' '));
    });

    const command = new Class(this.engine, args);
    try {
      await command.exec();
    } finally {
      await command.drop();
      restore();
    }

    return lines.join('\n');
  }

  // extract the actual text from a Slack event, stripping ONLY the bot's own mention
  protected cleanText(text: string): string {
    // strip only the bot's own mention (e.g. <@U12345678>), keeping other users' mentions
    if (this.botId) {
      text = text.replace(new RegExp(`<@${this.botId}>`, 'g'), ' ');
    }

    // clean up extra whitespace
    text = text.replace(/\s+/g, ' ').trim();

    return text;
  }

  // find agent using event.channel or fallback to default "marvin"
  protected findAgent(channel?: string): Agent | undefined {
    logger.debug('[SlackChannel.findAgent]', channel ? `channel=${channel}` : 'marvin');

    // diretly use marvin/orchestrator agent
    if (!channel) {
      return this.engine.agents[this.engine.config.settings.name];
    }

    // find ir first enabled agent that has slack configured
    for (const agent of Object.values(this.engine.agents)) {
      if (!agent.enabled) continue;

      // find the agent that has the slack+group configured
      if (agent.channels['slack'] === channel) {
        return agent;
      }
    }

    // fall back to the marvin agent (the caller handles a missing one)
    return this.engine.agents[this.engine.config.settings.name];
  }

  // translate common Slack API errors into actionable hints
  protected errorToHint(error: string | undefined): string {
    switch (error) {
      case 'not_authorized':
      case 'missing_scope':
        return '(hint: the bot needs the "chat:write" scope)';
      case 'channel_not_found':
        return '(hint: make sure the bot has been added/invited to the channel)';
      case 'invalid_auth':
        return '(hint: check the botToken, it looks invalid)';
      case 'account_inactive':
        return '(hint: the Slack bot token has been deactivated)';
      default:
        return '';
    }
  }

  // socket mode client factory
  protected newSocketClient(appToken: string): ISocketModeClient {
    return new SocketModeClient({
      appToken,
      logLevel: LogLevel.ERROR,
      autoReconnectEnabled: true,
      clientOptions: { retryConfig: { retries: 5 } }
    });
  }

  // web client factory
  protected newWebClient(botToken: string): IWebClient {
    return new WebClient(botToken, {
      logLevel: LogLevel.ERROR,
      retryConfig: { retries: 5 }
    });
  }
}
