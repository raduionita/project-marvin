import { SocketModeClient, LogLevel } from '@slack/socket-mode';
import { WebClient, ChatUpdateArguments, ChatUpdateResponse, ChatPostMessageArguments, ChatPostMessageResponse, ViewsPublishResponse,ViewsOpenArguments, ViewsOpenResponse, ViewsUpdateArguments, ViewsPublishArguments} from '@slack/web-api';
import { Channel, Message, ChannelMeta, Plan, PlanRef, PlanResult } from '../types.js';
import { Agent } from '../agent.js';
import type Engine from '../engine.js';
import { listCommands, loadCommand } from '../commands/index.js';
import { setDefaultOutput } from '../logger.js';
import * as constants from '../constants.js';
import logger from '../logger.js';
import { readError } from '../helpers/error.js';
import { delay } from '../helpers/index.js';
import { PlanRun } from '../plan.js';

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
    update: (args: ChatUpdateArguments) => Promise<ChatUpdateResponse>;
  };
  views?: {
    publish: (args: ViewsPublishArguments) => Promise<ViewsPublishResponse>;
    update: (args: ViewsUpdateArguments) => Promise<ViewsPublishResponse>;
    open: (args: ViewsOpenArguments) => Promise<ViewsOpenResponse>;
  };
  conversations: {
    list: (args?: any) => Promise<any>;
  };
  users: {
    info: (args?: any) => Promise<any>;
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

  // the bot's actor id (Slack's "B..." bot_id), used to recognize its own posts
  protected botActorId: string = '';

  // the DM channel where operational notices are posted (the app's own
  // conversation with the primary workspace owner); memory-only and
  // re-resolved from Slack after a restart
  protected noticeChannel: string = '';

  // primary owner user id, cached after the first users.info lookup
  protected ownerId: string = '';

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
      this.botActorId = typeof auth.bot_id === 'string' ? auth.bot_id : '';

      // the bot's DM channel is the target for operational notices; discovery
      // is best-effort and never blocks startup (missing scopes are fine)
      await this.resolveNoticeChannel();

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

  // true when the Slack user is the workspace's primary owner. needs
  // users:read; the result is cached so later DMs skip the API call
  protected async isPrimaryOwner(userId: string): Promise<boolean> {
    if (!userId) return false;
    if (this.ownerId) return this.ownerId === userId;

    try {
      const response = await this.webClient.users.info({ user: userId });
      if (!response || !response.ok) {
        logger.debug('[SlackChannel.isPrimaryOwner]', 'cannot read user:', response?.error || 'unknown error');
        return false;
      }
      if (response.user?.is_primary_owner) {
        this.ownerId = userId;
        return true;
      }
    } catch (err) {
      logger.debug('[SlackChannel.isPrimaryOwner]', 'error:', (err as Error).message);
    }

    return false;
  }

  // find the bot's DM with the workspace primary owner: a single existing IM
  // is unambiguous, otherwise match the owner via users.info (requires
  // im:read and users:read; optional after an owner DM in this process)
  protected async resolveNoticeChannel(): Promise<string> {
    if (this.noticeChannel) return this.noticeChannel;

    try {
      const response = await this.webClient.conversations.list({
        types: 'im',
        limit: 200,
        exclude_archived: true,
      });

      if (!response || !response.ok) {
        logger.debug('[SlackChannel.resolveNoticeChannel]', 'cannot list DMs:', response?.error || 'unknown error');
        return '';
      }

      const ims = (response.channels || []).filter((channel: any) =>
        channel && channel.id && !channel.is_user_deleted && (channel.is_im || channel.user)
      );

      if (ims.length === 1) {
        this.noticeChannel = ims[0].id;
        logger.debug('[SlackChannel.resolveNoticeChannel]', `using DM ${ims[0].id}`);
        return ims[0].id;
      }

      if (ims.length === 0) {
        logger.debug('[SlackChannel.resolveNoticeChannel]', 'no DM channel found; message Marvin directly to set one');
        return '';
      }

      // multiple DMs: send notices to the primary owner, never to an
      // arbitrary user
      for (const im of ims) {
        const user = typeof im.user === 'string' ? im.user : '';
        if (!user) continue;
        if (await this.isPrimaryOwner(user)) {
          this.noticeChannel = im.id;
          logger.debug('[SlackChannel.resolveNoticeChannel]', `using primary owner DM ${im.id}`);
          return im.id;
        }
      }

      logger.warn('[SlackChannel.resolveNoticeChannel]', `multiple DMs (${ims.length}) but no primary owner DM; add users:read or message Marvin as the workspace owner`);
    } catch (err) {
      logger.debug('[SlackChannel.resolveNoticeChannel]', 'error:', (err as Error).message);
    }

    return '';
  }

  // operational notice (startup, update availability, ...) in the primary
  // owner's DM
  public async notify(text: string): Promise<boolean> {
    if (!this.webClient) {
      logger.warn('[SlackChannel.notify]', 'not attached, skipping notice');
      return false;
    }

    const channel = await this.resolveNoticeChannel();
    if (!channel) {
      logger.warn('[SlackChannel.notify]', 'no DM channel available, skipping notice');
      return false;
    }

    const reply = await this.sendMessage({ role: 'assistant', content: text, group: channel, thread: undefined });
    if (!reply.ok) {
      logger.warn('[SlackChannel.notify]', 'notice failed:', reply.error);
      return false;
    }

    return true;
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

  // rich_text wrapper for task card details/output; slack needs one section
  // per line because a rich_text_section cannot contain line breaks. blank
  // lines are skipped: a text element must have at least one character, so
  // an empty section makes slack reject the whole block (invalid_blocks).
  protected static richText(text: string) {
    const lines = text.split('\n').filter(line => line.trim().length > 0);
    if (lines.length === 0) return undefined;

    return {
      type: 'rich_text',
      elements: lines.map(line => ({
        type: 'rich_text_section',
        elements: [{ type: 'text', text: line }],
      })),
    };
  }

  // one task card + a compact context footer, instead of three markdown posts
  protected static cardBlocks(options: { taskId: string; title: string; status: string; details?: string; output?: string; footer?: string }) {
    const details = SlackChannel.richText(options.details || '');
    const output = SlackChannel.richText(options.output || '');
    const blocks: any[] = [
      {
        type: 'task_card',
        task_id: options.taskId,
        // task_card.title is a plain string, not a text object
        title: options.title,
        status: options.status,
        ...(details ? { details } : {}),
        ...(output ? { output } : {}),
      },
    ];

    if (options.footer) {
      blocks.push({
        type: 'context',
        elements: [{ type: 'mrkdwn', text: options.footer }],
      });
    }

    return blocks;
  }

  // post a task card; returns ok:false so callers can fall back to markdown
  protected async postCard(channel: string, thread: string | undefined, blocks: any[], text: string): Promise<SlackResponse> {
    try {
      const response = await this.webClient.chat.postMessage({
        channel,
        thread_ts: thread || undefined,
        text,
        blocks,
      });

      if (!response.ok) {
        return { ts: '', ok: false, error: response.error, message: response.error };
      }

      return {
        ts: response.ts || response.message?.ts || '',
        ok: true,
        error: '',
        channel: response.channel || channel,
      };
    } catch (err) {
      logger.warn('[SlackChannel.postCard]', 'failed to post task card:', (err as Error).message);
      return { ts: '', ok: false, error: (err as Error).message, message: '(task card failed)' };
    }
  }

  // update the progress card in place (complete/error)
  protected async updateCard(channel: string, ts: string, blocks: any[], text: string): Promise<boolean> {
    try {
      const response = await this.webClient.chat.update({ channel, ts, text, blocks });
      return !!response.ok;
    } catch (err) {
      logger.warn('[SlackChannel.updateCard]', 'failed to update task card:', (err as Error).message);
      return false;
    }
  }

  protected static cardFooter(agentId: string, modelId: string | undefined, usage: number | undefined): string {
    return `*Agent*: \`${agentId || '(none)'}\` · *Model*: \`${modelId || '(none)'}\` · *Usage*: \`${usage || '(none)'}\``;
  }

  // one "plan" block: a collection of task cards (no per-task type field)
  protected static planBlocks(plan: Plan) {
    return [
      {
        type: 'plan',
        block_id: plan.id,
        title: plan.title,
        tasks: plan.tasks.map(task => {
          const details = SlackChannel.richText(task.details || '');
          const output = SlackChannel.richText(task.output || '');
          return {
            task_id: task.id,
            title: task.title,
            status: task.status,
            ...(details ? { details } : {}),
            ...(output ? { output } : {}),
          };
        }),
      },
    ];
  }

  // post the run's plan message; later steps update it in place
  async startPlan(plan: Plan, message: Message): Promise<PlanResult> {
    if (!this.webClient) return { ok: false, error: 'slack not attached' };
    if (!message.group) return { ok: false, error: 'no channel provided' };

    const res = await this.postCard(message.group, message.thread, SlackChannel.planBlocks(plan), plan.title);
    if (!res.ok) return { ok: false, error: res.error };

    return { ok: true, ref: { channel: res.channel || message.group, messageId: res.ts } };
  }

  async updatePlan(ref: PlanRef, plan: Plan): Promise<PlanResult> {
    if (!this.webClient) return { ok: false, error: 'slack not attached' };
    if (!ref.channel || !ref.messageId) return { ok: false, error: 'missing plan reference' };

    const ok = await this.updateCard(ref.channel, ref.messageId, SlackChannel.planBlocks(plan), plan.title);
    return ok ? { ok: true, ref } : { ok: false, error: 'update failed' };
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

      // task results are rendered as one completed card (short answers only;
      // long articles keep the chunked markdown path below)
      if (message.agent && message.content && message.content.length <= constants.SLACK_CARD_MAX_CHARS) {
        const blocks = SlackChannel.cardBlocks({
          taskId: `task-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          title: `${message.agent} finished a task`,
          status: 'complete',
          details: message.model ? `Model: ${message.model}` : undefined,
          output: message.content,
          footer: SlackChannel.cardFooter(message.agent, message.model, message.usage),
        });

        const card = await this.postCard(message.group, message.thread, blocks, `${message.agent} finished a task`);
        if (card.ok) return { ...card, message: '(task card)' };
        logger.warn('[SlackChannel.sendMessage]', 'task card rejected, falling back to markdown');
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
    // never feed a bot/app post (including our own notices) back into the AI
    // loop: Slack can echo chat.postMessage events as "message" events
    if (this.isBotMessage(event)) {
      logger.debug('[SlackChannel.onMessage]', 'ignoring bot message');
      return await ack({ text: '(ignored)' });
    }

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

      // one plan message for the run; each loop step appends/updates a task
      const plan = new PlanRun(`plan-${event.channel}-${thread || Date.now()}`, agentId, [
        { channel: this, group: event.channel, thread },
      ]);

      // ! process through Marvin's AI loop (executes model calls + tool execution)
      const result = await agent.sendChat(chatId, text, true, constants.DEFAULT_MAX_STEPS, 0, event => plan.handle(event));
      if (result.error) {
        logger.error('[SlackChannel.onMessage]', `AI loop failed for agent ${agentId}:`, result.error);
      }

      const content = result.error ? `(AI loop error: ${result.error})` : (result.content || '(no response)');
      const planned = await plan.finish(result.error ? undefined : content, result.error);
      if (planned) return;

      // plan unavailable (rejected or no steps): concise markdown fallback
      const footer = SlackChannel.cardFooter(agentId, modelId, result.usage);
      const body = await this.sendMessage({ role: 'assistant', content: `${content}\n\n---\n${footer}`, group: event.channel, thread});
      if (!body.ok) {
        logger.warn('[SlackChannel.onMessage]', 'failed to post respose:', body.error, body.message);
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

  // true for our own bot posts and any other bot/app message. operational
  // notices are posted with chat.postMessage; if Slack echoes that event we
  // must discard it instead of running it through the AI loop again
  protected isBotMessage(event: { [key: string]: any }): boolean {
    const isSelf = (!!this.botId && event.user === this.botId)
      || (!!this.botActorId && event.bot_id === this.botActorId);
    return isSelf || event.subtype === 'bot_message' || !!event.bot_id;
  }

  // route SocketMode "message" events: DM messages reach onMessage,
  // everything else (bot's own messages, channel messages) is acknowledged & ignored
  protected async onSocketMessage({ event, body, ack }: HandlerParams) {
    try {
      if (event.channel_type !== 'im' || this.isBotMessage(event)) {
        return await ack({ text: '(ignored)' });
      }
      // an owner DM is a reliable notice target; other DMs must not override it
      const sender = typeof event.user === 'string' ? event.user : '';
      if (event.channel && await this.isPrimaryOwner(sender) && event.channel !== this.noticeChannel) {
        this.noticeChannel = event.channel;
        logger.debug('[SlackChannel.onSocketMessage]', `notice target set to primary owner DM ${event.channel}`);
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
