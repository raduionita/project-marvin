import { test, expect } from 'bun:test';
import { ChatPostMessageArguments, ChatPostMessageResponse, ChatUpdateArguments, ChatUpdateResponse } from '@slack/web-api';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import Engine from '../engine.js';
import { captureLogger } from '../helpers/tests.js';
import { Config, Message, Model, Chat, Reply, Plan } from '../types.js';
import { Agent } from '../agent.js';
import SlackChannel from './slack.js';
import { type HandlerParams, type ISocketModeClient, type IWebClient } from './slack.js'
import GetDateTool from '../tools/get_date.js';
import * as constants from '../constants.js';

// ============================================================================
// Mocks - Slack SDK clients + LLM model (no real external calls)
// ============================================================================

class MockSocketModeClient implements ISocketModeClient {
  public started = false;
  public startError: Error | null = null;
  private handlers: Record<string, Array<(...args: any[]) => any>> = {};

  on(event: string, handler: (...args: any[]) => any) {
    if (!this.handlers[event]) this.handlers[event] = [];
    this.handlers[event]!.push(handler);
  }

  async start() {
    if (this.startError) {
      throw this.startError;
    }
    this.started = true;
  }

  async disconnect() {
    this.started = false;
  }

  async emit(event: string, ...args: unknown[]) {
    const handlers = this.handlers[event];
    if (!handlers) return;
    for (const handler of handlers) {
      await handler(...args);
    }
  }
}

interface PostMessageCall {
  channel?: string;
  thread_ts?: string;
  text?: string;
  blocks?: any[];
}

class MockWebClient implements IWebClient {
  public postMessageCalls: PostMessageCall[] = [];
  public updateCalls: { channel?: string; ts?: string; text?: string; blocks?: any[] }[] = [];
  public postMessageResult: ChatPostMessageResponse | null = null;
  public updateResult: ChatUpdateResponse | null = null;
  // optional per-call results (chunking/retry tests); falls back to postMessageResult
  public postMessageQueue: ChatPostMessageResponse[] = [];
  public conversationListResult: any = { ok: true, channels: [] };
  public authTestResult: any = { ok: true, user_id: 'U12345678' };
  public userInfoResults: Record<string, any> = {};
  public userInfoCalls: string[] = [];

  setPostMessageResult(result: ChatPostMessageResponse) {
    this.postMessageResult = result;
  }

  queuePostMessageResults(results: ChatPostMessageResponse[]) {
    this.postMessageQueue = [...results];
  }

  setConversationListResult(result: any) {
    this.conversationListResult = result;
  }

  setAuthTestResult(result: any) {
    this.authTestResult = result;
  }

  setUserInfoResult(userId: string, result: any) {
    this.userInfoResults[userId] = result;
  }

  public chat = {
    postMessage: async (args: ChatPostMessageArguments): Promise<ChatPostMessageResponse> => {
      this.postMessageCalls.push(args);
      if (this.postMessageQueue.length > 0) return this.postMessageQueue.shift()!;
      return this.postMessageResult!;
    },
    update: async (args: ChatUpdateArguments): Promise<ChatUpdateResponse> => {
      this.updateCalls.push(args as { channel?: string; ts?: string; text?: string; blocks?: any[] });
      if (this.updateResult) return this.updateResult;
      return { ok: true } as ChatUpdateResponse;
    },
  };

  public conversations = {
    list: async (): Promise<any> => {
      return this.conversationListResult;
    },
  };

  public users = {
    info: async (args?: any): Promise<any> => {
      const userId = typeof args?.user === 'string' ? args.user : '';
      this.userInfoCalls.push(userId);
      return this.userInfoResults[userId] ?? { ok: false, error: 'user_not_found' };
    },
  };

  public auth = {
    test: async (): Promise<any> => {
      return this.authTestResult;
    },
  };
}

// MockSlackChannel only replaces the client factories to inject the mocked SDK
// clients. load() and all handlers (onMessage, sendMessage, ...)
// run the REAL code.
class MockSlackChannel extends SlackChannel {
  public mockSok: MockSocketModeClient;
  public mockWeb: MockWebClient;

  constructor(engine: Engine) {
    super(engine);
    this.mockSok = new MockSocketModeClient();
    this.mockWeb = new MockWebClient();
  }

  protected newSocketClient(_appToken: string): ISocketModeClient {
    return this.mockSok;
  }

  protected newWebClient(_botToken: string): IWebClient {
    return this.mockWeb;
  }

  // expose protected members for tests
  findAgent(channel?: string): Agent | undefined {
    return super.findAgent(channel);
  }

  cleanText(text: string): string {
    return super.cleanText(text);
  }

  setBotId(id: string) {
    this.botId = id;
  }

  getBotId(): string {
    return this.botId;
  }

  async onError(err: Error) { return super.onError(err); }
  async onConnecting() { return super.onConnecting(); }
  async onConnected() { return super.onConnected(); }
  async onDisconnected(err: Error) { return super.onDisconnected(err); }
}

// A real Model subclass that returns a controllable list of replies.
class MockModel extends Model {
  enabled = true;
  default = true;
  provider = 'openai' as const;
  model = 'mock';
  baseUrl = '';
  apiKey = '';
  temperature = 0.7;
  topP = 0.95;
  topK = 40;
  maxTokens = 8192;
  n = 1;
  userId = 'test';
  reasoning = 'high';
  tools: any[] = [];

  callCount = 0;
  fail = false;
  private replies: Reply[];

  constructor(engine: Engine, replies: Reply[] = []) {
    super(engine, {});
    this.replies = replies;
  }

  async sendChat(_chat: Chat): Promise<Reply> {
    this.callCount++;
    if (this.fail) {
      throw new Error('mock model failure');
    }
    const reply = this.replies.shift();
    if (reply) return reply;
    return {
      id: 'default',
      stop: true,
      finish: 'stop',
      usage: { completion: 0, prompt: 0 },
      message: { role: 'assistant', content: '(default reply)' },
    } as Reply;
  }
}

// ============================================================================
// Helpers
// ============================================================================

function reply(content: string, opts: { stop?: boolean; tools?: Message['tools'] } = {}): Reply {
  return {
    id: 'r-' + Math.random().toString(36).slice(2, 8),
    stop: opts.stop ?? true,
    finish: 'stop',
    usage: { completion: 1, prompt: 1 },
    message: { role: 'assistant', content, tools: opts.tools },
  } as Reply;
}

function mockConfig(options: {
  channels?: Config['channels'];
  agents?: Config['agents'];
} = {}): Config {
  return {
    settings: { name: 'marvin', port: 7331, host: '127.0.0.1', apiToken: 'changeme' },
    channels: options.channels || {},
    models: {},
    agents: options.agents || {},
    tasks: {},
    mcps: {},
  };
}

function buildEngine(opts: { replies?: Reply[]; fail?: boolean } = {}): { engine: Engine; model: MockModel; channel: MockSlackChannel } {
  const engine = new Engine();
  engine.state = 'exec';
  engine.work = mkdtempSync(join(tmpdir(), 'marvin-slack-'));
  engine.tools['get_date'] = new GetDateTool(engine);

  engine.config = mockConfig({
    channels: { slack: { enabled: true, appToken: 'xapp-test', botToken: 'xoxb-test' } },
    agents: { marvin: { enabled: true, channels: { slack: 'C123' } } },
  });

  const model = new MockModel(engine, opts.replies || []);
  model.fail = !!opts.fail;
  engine.models['mock.model'] = model;

  engine.agents['marvin'] = new Agent(engine, {
    id: 'marvin',
    enabled: true,
    identity: 'You are Marvin.',
    channels: { slack: 'C123' },
    model: model,
  });

  const channel = new MockSlackChannel(engine);
  return { engine, model, channel };
}

// build a channel wired to the mock Slack SDK clients
function buildChannel(): MockSlackChannel {
  const engine = new Engine();
  engine.work = mkdtempSync(join(tmpdir(), 'marvin-slack-'));
  engine.config = mockConfig({
    channels: { slack: { enabled: true, appToken: 'xapp-test', botToken: 'xoxb-test' } },
  });
  const channel = new MockSlackChannel(engine);
  return channel;
}

function mentionEvent(overrides: { [key: string]: any } = {}): { event: any; body: any; ack: () => Promise<void> } {
  return {
    event: {
      type: 'app_mention',
      text: '<@U12345678> hello marvin',
      channel: 'C123',
      ts: '1700000000.001',
      thread_ts: '1700000000.001',
      event_ts: '1700000000.001',
      ...overrides,
    },
    body: { callback_id: 'app_mention' },
    ack: async () => {},
  };
}

// ============================================================================
// extractText tests (real implementation, exposed via MockSlackChannel)
// ============================================================================

test('extractText returns raw text when no mention present', () => {
  const { channel } = buildEngine();
  expect(channel.cleanText('hello world')).toBe('hello world');
});

test('extractText strips the bot\'s own mention from text', () => {
  const { channel } = buildEngine();
  channel.setBotId('U12345678');
  expect(channel.cleanText('<@U12345678> hello there')).toBe('hello there');
});

test('extractText handles text with only a bot mention', () => {
  const { channel } = buildEngine();
  channel.setBotId('U12345678');
  expect(channel.cleanText('<@U12345678>')).toBe('');
});

test('extractText strips only the bot mention, keeping other users mentions', () => {
  const { channel } = buildEngine();
  channel.setBotId('U222');
  expect(channel.cleanText('<@U111><@U222> hello friends')).toBe('<@U111> hello friends');
});

test('extractText keeps mentions when the bot id is unknown', () => {
  const { channel } = buildEngine();
  expect(channel.cleanText('<@U12345678> hello there')).toBe('<@U12345678> hello there');
});

test('extractText handles missing text field', () => {
  const { channel } = buildEngine();
  expect(channel.cleanText('')).toBe('');
});

test('extractText preserves links and formatting', () => {
  const { channel } = buildEngine();
  channel.setBotId('U12345678');
  expect(channel.cleanText('<@U12345678> check <http://example.com|this link> *bold* :smile:'))
    .toBe('check <http://example.com|this link> *bold* :smile:');
});

// ============================================================================
// findAgent tests (real implementation)
// ============================================================================

test('findAgent returns agent whose channels.slack matches the passed channel', () => {
  const engine = new Engine();
  engine.agents['agent-1'] = new Agent(engine, { id: 'agent-1', enabled: true, identity: '', channels: { slack: 'C123' }, model: {} as never });
  engine.agents['agent-2'] = new Agent(engine, { id: 'agent-2', enabled: true, identity: '', channels: { slack: 'C456' }, model: {} as never });

  const channel = new MockSlackChannel(engine);
  expect(channel.findAgent('C123')!.id).toBe('agent-1');
});

test('findAgent returns default agent when no channel is passed', () => {
  const engine = new Engine();
  engine.config = mockConfig();
  engine.agents['marvin'] = new Agent(engine, { id: 'marvin', enabled: true, identity: '', channels: {}, model: {} as never });

  const channel = new MockSlackChannel(engine);
  expect(channel.findAgent()!.id).toBe('marvin');
});

test('findAgent skips disabled agents', () => {
  const engine = new Engine();
  engine.config = mockConfig();
  engine.agents['disabled-agent'] = new Agent(engine, { id: 'disabled-agent', enabled: false, identity: '', channels: { slack: 'C999' }, model: {} as never });
  engine.agents['active-agent'] = new Agent(engine, { id: 'active-agent', enabled: true, identity: '', channels: { slack: 'C789' }, model: {} as never });

  const channel = new MockSlackChannel(engine);
  expect(channel.findAgent('C789')!.id).toBe('active-agent');
});

test('findAgent falls back to the default agent when no channel matches', () => {
  const engine = new Engine();
  engine.config = mockConfig();
  engine.agents['marvin'] = new Agent(engine, { id: 'marvin', enabled: true, identity: '', channels: { slack: 'CDEFAULT' }, model: {} as never });

  const channel = new MockSlackChannel(engine);
  expect(channel.findAgent('CUNKNOWN')!.id).toBe('marvin');
});

// ============================================================================
// load() / drop() tests
// ============================================================================

test('load() injects mock clients and starts the socket', async () => {
  const { channel } = buildEngine();
  await channel.load();

  expect(channel.mockSok.started).toBe(true);
  expect(channel.mockWeb).toBeDefined();
});

test('drop() disconnects the mock socket', async () => {
  const { channel } = buildEngine();
  await channel.load();
  await channel.drop();

  expect(channel.mockSok.started).toBe(false);
});

test('drop() before load does not throw', async () => {
  const { channel } = buildEngine();
  await channel.drop();
});

// ============================================================================
// load() prereq tests (real load() + mock web client via factories)
// ============================================================================

test('load() passes prereqs with valid tokens and starts the socket', async () => {
  const { channel } = buildEngine();
  await channel.load();

  expect(channel.mockSok.started).toBe(true);
  expect(channel.getBotId()).toBe('U12345678');
});

test('load() skips when appToken is not a socket-mode token', async () => {
  const { channel, engine } = buildEngine();
  engine.config.channels.slack = { enabled: true, appToken: 'xoxb-wrong-format', botToken: 'xoxb-real' };
  await channel.load();

  expect(channel.mockSok.started).toBe(false);
});

test('load() skips when botToken is not a bot token', async () => {
  const { channel, engine } = buildEngine();
  engine.config.channels.slack = { enabled: true, appToken: 'xapp-1-real', botToken: 'xapp-wrong-format' };
  await channel.load();

  expect(channel.mockSok.started).toBe(false);
});

test('load() skips when the bot token is invalid (auth.test fails)', async () => {
  const { channel } = buildEngine();
  channel.mockWeb.setAuthTestResult({ ok: false, error: 'invalid_auth' });
  await channel.load();

  expect(channel.mockSok.started).toBe(false);
});

test('load() skips when the app token is invalid (socket start fails)', async () => {
  const { channel } = buildEngine();
  channel.mockSok.startError = new Error('An API error occurred: invalid_auth');
  await channel.load();

  expect(channel.mockSok.started).toBe(false);
});

// ============================================================================
// sendMessage() tests (real implementation + mock web client)
// ============================================================================

test('sendMessage() posts to Slack and returns a SlackResponse', async () => {
  const { channel } = buildEngine();
  await channel.load();

  channel.mockWeb.setPostMessageResult({
    ok: true, ts: '1700000000.123', channel: 'C123',
    message: { text: 'reply text', ts: '1700000000.123' },
  } as ChatPostMessageResponse);

  const result = await channel.sendMessage({ role: 'assistant', content: 'hello', group: 'C123' });

  expect(result.ok).toBe(true);
  expect(result.ts).toBe('1700000000.123');
  expect(result.channel).toBe('C123');
});

test('sendMessage() includes thread_ts for threaded messages', async () => {
  const { channel } = buildEngine();
  await channel.load();

  channel.mockWeb.setPostMessageResult({
    ok: true, ts: '1700000000.456', channel: 'C123',
    message: { text: 'thread reply', ts: '1700000000.456' },
  } as ChatPostMessageResponse);

  const result = await channel.sendMessage({
    role: 'assistant', content: 'thread reply', group: 'C123', thread: '1700000000.999',
  });

  expect(channel.mockWeb.postMessageCalls[0]!.channel).toBe('C123');
  expect(channel.mockWeb.postMessageCalls[0]!.thread_ts).toBe('1700000000.999');
  expect(result.ok).toBe(true);
});

test('sendMessage() always sends the LLM markdown in a markdown block', async () => {
  const { channel } = buildEngine();
  await channel.load();

  channel.mockWeb.setPostMessageResult({
    ok: true, ts: '1700000000.124', channel: 'C123',
    message: { text: 'reply', ts: '1700000000.124' },
  } as ChatPostMessageResponse);

  await channel.sendMessage({ role: 'assistant', content: '## Header\n\nParagraph', group: 'C123' });

  const call = channel.mockWeb.postMessageCalls[0]!;
  expect(call.blocks).toEqual([{ type: 'divider' }, { type: 'markdown', text: '## Header\n\nParagraph' }]);
  expect(call.text).toBeUndefined();
});

test('sendMessage() reports failure on channel mismatch', async () => {
  const { channel } = buildEngine();
  await channel.load();

  channel.mockWeb.setPostMessageResult({
    ok: true, ts: '1700000000.789', channel: 'C456',
    message: { text: 'sent elsewhere' },
  } as ChatPostMessageResponse);

  const result = await channel.sendMessage({
    role: 'assistant', content: 'sent elsewhere', group: 'C123',
  });

  expect(result.ok).toBe(true);
  expect(result.error).toBeDefined();
});

test('sendMessage() returns ok:false when web client is not attached', async () => {
  const { channel } = buildEngine();
  // do not call load() - web is undefined

  const result = await channel.sendMessage({ role: 'assistant', content: 'hello', group: 'C123' });

  expect(result.ok).toBe(false);
  expect(result.error).toContain('not attached');
});

test('sendMessage() reports actionable hints for known Slack errors', async () => {
  const { channel } = buildEngine();
  await channel.load();

  channel.mockWeb.setPostMessageResult({
    ok: false, error: 'missing_scope', message: {},
  } as ChatPostMessageResponse);

  const result = await channel.sendMessage({ role: 'assistant', content: 'hello', group: 'C123' });

  expect(result.ok).toBe(false);
  expect(result.error).toBe('missing_scope');
  expect(result.message).toContain('chat:write');
});

test('listGroups() maps Slack channels to ids', async () => {
  const { channel } = buildEngine();
  await channel.load();

  channel.mockWeb.setConversationListResult({
    ok: true,
    channels: [{ id: 'C1', name: 'general' }, { id: 'C2', name: 'random' }],
  });

  const info = await channel.info();
  expect(info).toEqual({ groups: { C1: 'general', C2: 'random' } });
});

// ============================================================================
// End-to-end ingress: Slack event → Marvin AI loop → Slack reply
// ============================================================================

function cardOutput(blocks?: any[]): string | undefined {
  return blocks?.[0]?.output?.elements?.[0]?.elements?.[0]?.text;
}

function cardStatus(blocks?: any[]): string | undefined {
  return blocks?.[0]?.status;
}

function planTasks(blocks?: any[]): any[] {
  return blocks?.[0]?.tasks || [];
}

function taskOutput(task: any): string | undefined {
  return task?.output?.elements?.[0]?.elements?.[0]?.text;
}

test('E2E: app_mention → LLM → Slack reply', async () => {
  const { model, channel } = buildEngine({ replies: [reply('Hello there!')] });
  await channel.load();
  channel.mockWeb.setPostMessageResult({
    ok: true, ts: '1700000000.001', channel: 'C123',
    message: { text: 'Hello there!', ts: '1700000000.001' },
  } as ChatPostMessageResponse);

  let acked = false;
  await channel.mockSok.emit('app_mention', {
    event: mentionEvent().event,
    body: { callback_id: 'app_mention' },
    ack: async () => { acked = true; },
  });

  expect(acked).toBe(true);
  expect(model.callCount).toBe(1);

  // one plan message is posted, then updated in place (same ts, no new cards)
  expect(channel.mockWeb.postMessageCalls.length).toBe(2);
  const working = channel.mockWeb.postMessageCalls[0]!;
  expect(working.channel).toBe('C123');
  expect(working.thread_ts).toBe('1700000000.001');
  expect(working.blocks![0].type).toBe('plan');
  expect(working.blocks![0].block_id).toBe('plan-C123-1700000000.001');
  expect(working.blocks![0].title).toBe('marvin');
  expect(planTasks(working.blocks)[0]!.title).toBe('Thinking…');
  expect(planTasks(working.blocks)[0]!.status).toBe('in_progress');

  expect(channel.mockWeb.updateCalls.length).toBeGreaterThan(0);
  expect(channel.mockWeb.updateCalls.every(u => u.ts === '1700000000.001')).toBe(true);
  const final = channel.mockWeb.updateCalls.at(-1)!;
  const tasks = planTasks(final.blocks);
  expect(tasks[0]!.status).toBe('complete');
  expect(tasks.at(-1)!.task_id.startsWith('step-')).toBe(true);
  expect(tasks.some((task: any) => task.task_id === 'result')).toBe(false);

  // the final answer is a plain reply in the plan message's thread
  const answer = channel.mockWeb.postMessageCalls[1]!;
  expect(answer.thread_ts).toBe('1700000000.001');
  expect(answer.blocks![1]!.text).toBe('Hello there!');
});

test('E2E: app_mention runs tools then posts the final answer', async () => {
  const { model, channel, engine } = buildEngine({
    replies: [
      reply('', { stop: false, tools: [{ id: 't1', name: 'get_date', arguments: { timestamp: 0 } }] }),
      reply('The date is 1/1/1970'),
    ],
  });
  await channel.load();
  channel.mockWeb.setPostMessageResult({
    ok: true, ts: '1700000000.002', channel: 'C123',
    message: { text: 'The date is 1/1/1970', ts: '1700000000.002' },
  } as ChatPostMessageResponse);

  await channel.mockSok.emit('app_mention', mentionEvent({ text: '<@U12345678> what is today?' }));

  expect(model.callCount).toBe(2);
  expect(channel.mockWeb.postMessageCalls.length).toBe(2);
  expect(channel.mockWeb.postMessageCalls[0]!.blocks![0].type).toBe('plan');
  const final = channel.mockWeb.updateCalls.at(-1)!;
  const tasks = planTasks(final.blocks);
  // one task per loop step, and the answer is not a card task
  expect(tasks.filter((task: any) => task.task_id.startsWith('step-')).length).toBe(2);
  expect(new Set(tasks.map((task: any) => task.task_id)).size).toBe(tasks.length);
  expect(tasks[0]!.title).toContain('get_date');
  expect(tasks[0]!.status).toBe('complete');
  expect(channel.mockWeb.postMessageCalls[1]!.blocks![1]!.text).toBe('The date is 1/1/1970');

  // tool result was persisted to the thread's chat history
  const chat = engine.agents['marvin']!.loadChat('slack-C123-1700000000.001');
  expect(chat).not.toBeNull();
  expect(chat!.messages.filter((m: Message) => m.role === 'tool').length).toBeGreaterThan(0);
});

test('E2E: message (im) → LLM → Slack DM reply', async () => {
  const { model, channel } = buildEngine({ replies: [reply('Direct message reply')] });
  await channel.load();
  channel.mockWeb.setPostMessageResult({
    ok: true, ts: '1700000000.003', channel: 'D123',
    message: { text: 'Direct message reply', ts: '1700000000.003' },
  } as ChatPostMessageResponse);

  await channel.mockSok.emit('message', {
    event: { text: 'hi marvin', channel: 'D123', channel_type: 'im', ts: '1700000000.003', event_ts: '1700000000.003' },
    body: {},
    ack: async () => {},
  });

  expect(model.callCount).toBe(1);
  expect(channel.mockWeb.postMessageCalls.length).toBe(2);
  expect(channel.mockWeb.postMessageCalls[0]!.channel).toBe('D123');
  expect(channel.mockWeb.postMessageCalls[0]!.blocks![0].type).toBe('plan');
  const final = channel.mockWeb.updateCalls.at(-1)!;
  expect(final.channel).toBe('D123');

  // the answer replies under the plan card, inside the user's thread
  const answer = channel.mockWeb.postMessageCalls[1]!;
  expect(answer.thread_ts).toBe('1700000000.003');
  expect(answer.blocks![1]!.text).toBe('Direct message reply');
});

test('E2E: non-im message events are acknowledged and ignored', async () => {
  const { model, channel } = buildEngine({ replies: [reply('should not post')] });
  await channel.load();
  channel.mockWeb.setPostMessageResult({
    ok: true, ts: '1700000000.010', channel: 'C123',
    message: { text: 'ignored', ts: '1700000000.010' },
  } as ChatPostMessageResponse);

  let acked = false;
  await channel.mockSok.emit('message', {
    event: { text: 'hi', channel: 'C123', channel_type: 'channel', ts: '1700000000.010' },
    body: {},
    ack: async () => { acked = true; },
  });

  expect(acked).toBe(true);
  expect(model.callCount).toBe(0);
  expect(channel.mockWeb.postMessageCalls.length).toBe(0);
});

test('E2E: the bot ignores its own DMs (no infinite loop)', async () => {
  const { model, channel } = buildEngine({ replies: [reply('should not post')] });
  await channel.load();
  channel.mockWeb.setPostMessageResult({
    ok: true, ts: '1700000000.011', channel: 'D123',
    message: { text: 'ignored', ts: '1700000000.011' },
  } as ChatPostMessageResponse);

  let acked = false;
  await channel.mockSok.emit('message', {
    event: { text: 'reply text', channel: 'D123', channel_type: 'im', subtype: 'bot_message', bot_id: 'B123', ts: '1700000000.011' },
    body: {},
    ack: async () => { acked = true; },
  });

  expect(acked).toBe(true);
  expect(model.callCount).toBe(0);
  expect(channel.mockWeb.postMessageCalls.length).toBe(0);
});

test('E2E: the bot ignores DMs from its own user even without a bot_id', async () => {
  const { model, channel } = buildEngine({ replies: [reply('should not post')] });
  await channel.load();

  let acked = false;
  await channel.mockSok.emit('message', {
    event: { text: 'Marvin v1.0.0 is online', channel: 'D123', channel_type: 'im', user: 'U12345678', ts: '1700000000.012' },
    body: {},
    ack: async () => { acked = true; },
  });

  expect(acked).toBe(true);
  expect(model.callCount).toBe(0);
  expect(channel.mockWeb.postMessageCalls.length).toBe(0);
});

test('E2E: a notify post echoed back by Slack does not re-enter the AI loop', async () => {
  const { model, channel } = buildEngine({ replies: [reply('should not post')] });
  channel.mockWeb.setConversationListResult({
    ok: true,
    channels: [{ id: 'D123', is_im: true, user: 'U1' }],
  });
  channel.mockWeb.setPostMessageResult(okResult('1700000000.014'));

  await channel.load();
  expect(await channel.notify('Marvin v1.0.0 is online')).toBe(true);

  const posted = channel.mockWeb.postMessageCalls[0]!;
  let acked = false;
  await channel.mockSok.emit('message', {
    event: {
      text: posted.text,
      channel: posted.channel,
      channel_type: 'im',
      subtype: 'bot_message',
      bot_id: 'B123',
      user: 'U12345678',
      ts: '1700000000.014',
    },
    body: {},
    ack: async () => { acked = true; },
  });

  expect(acked).toBe(true);
  expect(model.callCount).toBe(0);
  // only the notice was posted, not an AI response
  expect(channel.mockWeb.postMessageCalls.length).toBe(1);
});

test('E2E: empty DM acks with the placeholder reply', async () => {
  const { model, channel } = buildEngine({ replies: [reply('irrelevant')] });
  await channel.load();
  channel.mockWeb.setPostMessageResult({
    ok: true, ts: '1700000000.006', channel: 'D123',
    message: { text: '(no text content)', ts: '1700000000.006' },
  } as ChatPostMessageResponse);

  let ackText = '';
  await channel.mockSok.emit('message', {
    event: { text: '', channel: 'D123', channel_type: 'im', ts: '1700000000.013', event_ts: '1700000000.013' },
    body: {},
    ack: async (response: any) => { ackText = response?.text || ''; },
  });

  expect(model.callCount).toBe(0);
  expect(ackText).toBe('(no text content)');
  expect(channel.mockWeb.postMessageCalls.length).toBe(0);
});

test('E2E: mention with no text acks with the placeholder reply', async () => {
  const { model, channel } = buildEngine({ replies: [reply('irrelevant')] });
  await channel.load();
  channel.mockWeb.setPostMessageResult({
    ok: true, ts: '1700000000.004', channel: 'C123',
    message: { text: '(no text content)', ts: '1700000000.004' },
  } as ChatPostMessageResponse);

  let ackText = '';
  const ev = mentionEvent({ text: '<@U12345678>' });
  await channel.mockSok.emit('app_mention', {
    event: ev.event,
    body: ev.body,
    ack: async (response: any) => { ackText = response?.text || ''; },
  });

  expect(model.callCount).toBe(0);
  expect(ackText).toBe('(no text content)');
  expect(channel.mockWeb.postMessageCalls.length).toBe(0);
});

test('E2E: LLM failure posts an (AI loop error) reply', async () => {
  const { channel } = buildEngine({ fail: true });
  await channel.load();
  channel.mockWeb.setPostMessageResult({
    ok: true, ts: '1700000000.005', channel: 'C123',
    message: { text: '(AI loop error: mock model failure)', ts: '1700000000.005' },
  } as ChatPostMessageResponse);

  await channel.mockSok.emit('app_mention', mentionEvent());

  expect(channel.mockWeb.updateCalls.length).toBeGreaterThan(0);
  const task = planTasks(channel.mockWeb.updateCalls.at(-1)!.blocks).at(-1)!;
  expect(task.status).toBe('error');
  expect(taskOutput(task)).toContain('mock model failure');
});

test('E2E: empty AI content posts the (no response) placeholder', async () => {
  const { channel } = buildEngine({ replies: [reply('')] });
  await channel.load();
  channel.mockWeb.setPostMessageResult({
    ok: true, ts: '1700000000.005', channel: 'C123',
    message: { text: '(no response)', ts: '1700000000.005' },
  } as ChatPostMessageResponse);

  await channel.mockSok.emit('app_mention', mentionEvent());

  expect(channel.mockWeb.postMessageCalls[1]!.blocks![1]!.text).toBe('(no response)');
});

test('E2E: missing agent does not crash and posts a hint', async () => {
  const engine = new Engine();
  engine.state = 'exec';
  engine.config = mockConfig({
    channels: { slack: { enabled: true, appToken: 'xapp-test', botToken: 'xoxb-test' } },
    agents: {}, // no agents configured at all
  });
  const channel = new MockSlackChannel(engine);
  await channel.load();
  channel.mockWeb.setPostMessageResult({
    ok: true, ts: '1700000000.007', channel: 'C123',
    message: { text: '(failed to process your message)', ts: '1700000000.007' },
  } as ChatPostMessageResponse);

  await channel.mockSok.emit('app_mention', mentionEvent());

  // the user gets an actionable reply instead of silence
  expect(channel.mockWeb.postMessageCalls.length).toBe(1);
  expect(channel.mockWeb.postMessageCalls[0]!.blocks![1]!.text).toBe('(no agent configured to handle this message)');
});

test('E2E: a scheduled task publishes its result through Slack', async () => {
  const { engine, channel } = buildEngine({ replies: [reply('weekly digest')] });
  await channel.load();
  engine.channels['slack'] = channel;
  channel.mockWeb.setPostMessageResult({
    ok: true, ts: '1700000000.008', channel: 'C123',
    message: { text: 'weekly digest', ts: '1700000000.008' },
  } as ChatPostMessageResponse);

  // internal flow: the engine runs the task on the agent bound to Slack
  engine.tasks['digest'] = {
    id: 'digest', enabled: true, type: 'task', agent: engine.agents['marvin'],
    schedule: 3600, timeout: null, input: 'write the weekly digest',
  };

  await engine.execTask('digest');

  // channel flow: one plan message, then the answer as a thread reply
  expect(channel.mockWeb.postMessageCalls.length).toBe(2);
  const post = channel.mockWeb.postMessageCalls[0]!;
  expect(post.channel).toBe('C123');
  const plan = post.blocks![0]!;
  expect(plan.type).toBe('plan');
  expect(plan.block_id.startsWith('plan-digest-')).toBe(true);
  expect(plan.title).toBe('marvin · digest');

  const final = channel.mockWeb.updateCalls.at(-1)!;
  expect(final.ts).toBe('1700000000.008');
  const tasks = planTasks(final.blocks);
  expect(tasks.every((task: any) => task.task_id.startsWith('step-'))).toBe(true);

  const answer = channel.mockWeb.postMessageCalls[1]!;
  expect(answer.thread_ts).toBe('1700000000.008');
  expect(answer.blocks![1]!.text).toBe('weekly digest');

  clearTimeout(engine.tasks['digest']!.timeout!);
});

test('E2E: LLM output is posted to Slack unchanged', async () => {
  const { channel } = buildEngine({ replies: [reply('The answer is 42')] });
  await channel.load();
  channel.mockWeb.setPostMessageResult({
    ok: true, ts: '1700000000.006', channel: 'C123',
    message: { text: 'irrelevant', ts: '1700000000.006' },
  } as ChatPostMessageResponse);

  await channel.mockSok.emit('app_mention', mentionEvent());

  expect(channel.mockWeb.postMessageCalls[1]!.blocks![1]!.text).toBe('The answer is 42');
});

test('E2E: non-JSON LLM output is posted unchanged', async () => {
  const { channel } = buildEngine({ replies: [reply('plain text reply')] });
  await channel.load();
  channel.mockWeb.setPostMessageResult({
    ok: true, ts: '1700000000.007', channel: 'C123',
    message: { text: 'irrelevant', ts: '1700000000.007' },
  } as ChatPostMessageResponse);

  await channel.mockSok.emit('app_mention', mentionEvent());

  expect(channel.mockWeb.postMessageCalls[1]!.blocks![1]!.text).toBe('plain text reply');
});

// ============================================================================
// onSlashCommand + connection state handler tests
// ============================================================================

test('onSlashCommand pauses and resumes task scheduling', async () => {
  const { channel, engine } = buildEngine();
  await channel.load();
  channel.mockWeb.setPostMessageResult({
    ok: true, ts: '1700000000.030', channel: 'C123',
    message: { text: 'ok', ts: '1700000000.030' },
  } as ChatPostMessageResponse);

  await channel.mockSok.emit('slash_commands', {
    event: { channel_id: 'C123' },
    body: { command: '/marvin', text: 'pause', channel_id: 'C123' },
    ack: async () => {},
  });

  expect(engine.paused).toBe(true);
  expect(channel.mockWeb.postMessageCalls[0]!.blocks![1]!.text).toContain('tasks paused');

  await channel.mockSok.emit('slash_commands', {
    event: { channel_id: 'C123' },
    body: { command: '/marvin', text: 'resume', channel_id: 'C123' },
    ack: async () => {},
  });

  expect(engine.paused).toBe(false);
  expect(channel.mockWeb.postMessageCalls[1]!.blocks![1]!.text).toContain('tasks resumed');
});

test('onMessage falls back to markdown when task cards are rejected', async () => {
  const { channel } = buildEngine({ replies: [reply('fallback answer')] });
  await channel.load();

  // the plan post is rejected, then the markdown fallback succeeds
  channel.mockWeb.queuePostMessageResults([
    { ok: false, error: 'unknown_method' } as ChatPostMessageResponse,
    {
      ok: true, ts: '1700000000.032', channel: 'C123',
      message: { text: 'fallback answer', ts: '1700000000.032' },
    } as ChatPostMessageResponse,
  ]);

  await channel.mockSok.emit('app_mention', mentionEvent());

  expect(channel.mockWeb.updateCalls.length).toBe(0);
  expect(channel.mockWeb.postMessageCalls.length).toBe(2);
  const body = channel.mockWeb.postMessageCalls.at(-1)!;
  expect(body.blocks![1]!.text).toContain('fallback answer');
  expect(body.blocks![1]!.text).toContain('*Agent*: `marvin`');
});


test('onSlashCommand acks then posts the help output to the channel', async () => {
  const { channel } = buildEngine();
  await channel.load();
  channel.mockWeb.setPostMessageResult({
    ok: true, ts: '1700000000.020', channel: 'C123',
    message: { text: 'help text', ts: '1700000000.020' },
  } as ChatPostMessageResponse);

  let ackText = '';
  await channel.mockSok.emit('slash_commands', {
    event: { channel_id: 'C123' },
    body: { command: '/marvin', text: 'help', channel_id: 'C123' },
    ack: async (response: any) => { ackText = response?.text || ''; },
  });

  expect(ackText).toContain('');
  expect(channel.mockWeb.postMessageCalls.length).toBe(1);
  const posted = channel.mockWeb.postMessageCalls[0]!;
  expect(posted.channel).toBe('C123');
  expect(posted.blocks![1]!.text).toContain('usage: marvin [command]');
  expect(posted.blocks![1]!.text).toContain('version');
});

test('onSlashCommand forwards command args and posts the result', async () => {
  const { channel } = buildEngine();
  await channel.load();
  channel.mockWeb.setPostMessageResult({
    ok: true, ts: '1700000000.021', channel: 'C123',
    message: { text: 'skills list', ts: '1700000000.021' },
  } as ChatPostMessageResponse);

  await channel.mockSok.emit('slash_commands', {
    event: { channel_id: 'C123' },
    body: { command: '/marvin', text: 'skills list', channel_id: 'C123' },
    ack: async () => {},
  });

  const posted = channel.mockWeb.postMessageCalls[0]!;
  // the "list" arg was forwarded to SkillsCommand (without it, help would run)
  expect(posted.blocks![1]!.text).toContain('skills:');
});

test('onSlashCommand replies with an error for an unknown command', async () => {
  const { channel } = buildEngine();
  await channel.load();
  channel.mockWeb.setPostMessageResult({
    ok: true, ts: '1700000000.022', channel: 'C123',
    message: { text: 'error', ts: '1700000000.022' },
  } as ChatPostMessageResponse);

  await channel.mockSok.emit('slash_commands', {
    event: { channel_id: 'C123' },
    body: { command: '/marvin', text: 'foobar', channel_id: 'C123' },
    ack: async () => {},
  });

  const posted = channel.mockWeb.postMessageCalls[0]!;
  expect(posted.blocks![1]!.text).toContain('unknown command: foobar');
  expect(posted.blocks![1]!.text).toContain('available commands');
});

test('onSlashCommand does not expose blocked commands', async () => {
  const { channel } = buildEngine();
  await channel.load();
  channel.mockWeb.setPostMessageResult({
    ok: true, ts: '1700000000.023', channel: 'C123',
    message: { text: 'error', ts: '1700000000.023' },
  } as ChatPostMessageResponse);

  await channel.mockSok.emit('slash_commands', {
    event: { channel_id: 'C123' },
    body: { command: '/marvin', text: 'serve', channel_id: 'C123' },
    ack: async () => {},
  });

  const posted = channel.mockWeb.postMessageCalls[0]!;
  expect(posted.blocks![1]!.text).toContain('serve cannot be run from slack');
  // serve must not be listed among the available commands
  const list = (posted.blocks![1]!.text || '').split('available commands: ')[1] || '';
  expect(list).not.toContain('serve');

  await channel.mockSok.emit('slash_commands', {
    event: { channel_id: 'C123' },
    body: { command: '/marvin', text: 'disable', channel_id: 'C123' },
    ack: async () => {},
  });

  const second = channel.mockWeb.postMessageCalls[1]!;
  expect(second.blocks![1]!.text).toContain('disable cannot be run from slack');
});

test('onSlashCommand rejects interactive subcommands that would hang the daemon', async () => {
  const { channel } = buildEngine();
  await channel.load();
  channel.mockWeb.setPostMessageResult({
    ok: true, ts: '1700000000.024', channel: 'C123',
    message: { text: 'error', ts: '1700000000.024' },
  } as ChatPostMessageResponse);

  await channel.mockSok.emit('slash_commands', {
    event: { channel_id: 'C123' },
    body: { command: '/marvin', text: 'tasks add', channel_id: 'C123' },
    ack: async () => {},
  });

  const posted = channel.mockWeb.postMessageCalls[0]!;
  expect(posted.blocks![1]!.text).toContain('tasks add cannot be run from slack (interactive command)');
  expect(posted.blocks![1]!.text).toContain('available commands');

  await channel.mockSok.emit('slash_commands', {
    event: { channel_id: 'C123' },
    body: { command: '/marvin', text: 'agents chat', channel_id: 'C123' },
    ack: async () => {},
  });

  const second = channel.mockWeb.postMessageCalls[1]!;
  expect(second.blocks![1]!.text).toContain('agents chat cannot be run from slack (interactive command)');

  // other interactive/config-management subcommands are rejected too
  for (const [i, text] of ['skills use', 'mcps drop', 'channels bind'].entries()) {
    await channel.mockSok.emit('slash_commands', {
      event: { channel_id: 'C123' },
      body: { command: '/marvin', text, channel_id: 'C123' },
      ack: async () => {},
    });

    const posted = channel.mockWeb.postMessageCalls[2 + i]!;
    expect(posted.blocks![1]!.text).toContain(`${text} cannot be run from slack (interactive command)`);
  }
});

test('onSlashCommand blocks uninstall', async () => {
  const { channel } = buildEngine();
  await channel.load();
  channel.mockWeb.setPostMessageResult({
    ok: true, ts: '1700000000.025', channel: 'C123',
    message: { text: 'error', ts: '1700000000.025' },
  } as ChatPostMessageResponse);

  await channel.mockSok.emit('slash_commands', {
    event: { channel_id: 'C123' },
    body: { command: '/marvin', text: 'uninstall', channel_id: 'C123' },
    ack: async () => {},
  });

  const posted = channel.mockWeb.postMessageCalls[0]!;
  expect(posted.blocks![1]!.text).toContain('uninstall cannot be run from slack');
});

test('onError logs error to its logger', async () => {
  const { lines, restore } = captureLogger();
  const channel = buildChannel();
  await channel.load();

  await channel.onError(new Error('test error'));

  expect(lines.length).toBe(1);
  expect(lines[0]).toContain('test error');
  restore();
});

test('onConnected logs connected message', async () => {
  const { lines, restore } = captureLogger();
  const channel = buildChannel();
  await channel.load();

  await channel.onConnected();

  expect(lines[0]).toContain('connected');
  restore();
});

test('onDisconnected logs warning with error', async () => {
  const { lines, restore } = captureLogger();
  const channel = buildChannel();
  await channel.load();

  await channel.onDisconnected(new Error('network error'));

  expect(lines[0]).toContain('disconnected');
  restore();
});

// ============================================================================
// chunking + retry tests (long autonomous posts)
// ============================================================================

const okResult = (ts: string): ChatPostMessageResponse => ({
  ok: true, ts, channel: 'C123', message: { text: 'sent', ts },
}) as ChatPostMessageResponse;

test('sendMessage() splits long articles into chained posts', async () => {
  const { channel } = buildEngine();
  await channel.load();

  channel.mockWeb.queuePostMessageResults([okResult('1.1'), okResult('1.2'), okResult('1.3')]);

  // 30k chars of paragraphs -> 3 chunks below SLACK_MAX_BLOCK_CHARS
  const content = Array.from({ length: 30 }, (_, i) => `paragraph ${i} ` + 'x'.repeat(990)).join('\n\n');
  const result = await channel.sendMessage({ role: 'assistant', content, group: 'C123' });

  expect(channel.mockWeb.postMessageCalls.length).toBe(3);
  const calls = channel.mockWeb.postMessageCalls;

  // every chunk stays under the block limit
  for (const call of calls) {
    const block = (call.blocks as any[]).find((b) => b.type === 'markdown');
    expect(block.text.length <= constants.SLACK_MAX_BLOCK_CHARS).toBe(true);
  }

  // chunk 1 is the root post, the rest are replies under it
  expect(calls[0]!.thread_ts).toBeUndefined();
  expect(calls[1]!.thread_ts).toBe('1.1');
  expect(calls.at(-1)!.thread_ts).toBe('1.1');
  // divider only once
  expect(calls[0]!.blocks![0]).toEqual({ type: 'divider' });
  expect((calls[1]!.blocks as any[]).some((b) => b.type === 'divider')).toBe(false);
  expect(result.ok).toBe(true);
  expect(result.ts).toBe('1.1');
});

test('sendMessage() continues an existing thread from the first chunk', async () => {
  const { channel } = buildEngine();
  await channel.load();

  channel.mockWeb.queuePostMessageResults([okResult('2.1'), okResult('2.2')]);

  const content = 'a'.repeat(constants.SLACK_MAX_BLOCK_CHARS + 10);
  await channel.sendMessage({ role: 'assistant', content, group: 'C123', thread: '1.999' });

  const calls = channel.mockWeb.postMessageCalls;
  expect(calls[0]!.thread_ts).toBe('1.999');
  expect(calls[1]!.thread_ts).toBe('2.1');
});

test('sendMessage() retries a rate-limited chunk', async () => {
  const { channel } = buildEngine();
  await channel.load();

  channel.mockWeb.queuePostMessageResults([
    { ok: false, error: 'ratelimited', retryAfter: 0.001 } as ChatPostMessageResponse,
    okResult('3.1'),
  ]);

  const result = await channel.sendMessage({ role: 'assistant', content: 'hello', group: 'C123' });

  expect(channel.mockWeb.postMessageCalls.length).toBe(2);
  expect(result.ok).toBe(true);
  expect(result.ts).toBe('3.1');
});

test('sendMessage() gives up after exhausting retries', async () => {
  const { channel } = buildEngine();
  await channel.load();

  channel.mockWeb.queuePostMessageResults([
    { ok: false, error: 'ratelimited', retryAfter: 0.001 } as ChatPostMessageResponse,
    { ok: false, error: 'ratelimited', retryAfter: 0.001 } as ChatPostMessageResponse,
    { ok: false, error: 'ratelimited', retryAfter: 0.001 } as ChatPostMessageResponse,
  ]);

  const result = await channel.sendMessage({ role: 'assistant', content: 'hello', group: 'C123' });

  expect(channel.mockWeb.postMessageCalls.length).toBe(constants.SLACK_SEND_RETRIES);
  expect(result.ok).toBe(false);
  expect(result.error).toBe('ratelimited');
});

test('sendMessage() does not retry non-transient errors', async () => {
  const { channel } = buildEngine();
  await channel.load();

  channel.mockWeb.setPostMessageResult({ ok: false, error: 'channel_not_found', message: {} } as ChatPostMessageResponse);

  const result = await channel.sendMessage({ role: 'assistant', content: 'hello', group: 'C123' });

  expect(channel.mockWeb.postMessageCalls.length).toBe(1);
  expect(result.ok).toBe(false);
});

test('sendMessage() halves a chunk Slack rejects as too long', async () => {
  const { channel } = buildEngine();
  await channel.load();

  channel.mockWeb.queuePostMessageResults([
    { ok: false, error: 'msg_too_long', message: {} } as ChatPostMessageResponse,
    okResult('4.1'),
    okResult('4.2'),
  ]);

  const content = 'y'.repeat(200);
  const result = await channel.sendMessage({ role: 'assistant', content, group: 'C123' });

  expect(channel.mockWeb.postMessageCalls.length).toBe(3);
  const calls = channel.mockWeb.postMessageCalls;
  // first retry is the head half (new root), the tail replies under it
  expect(calls[1]!.thread_ts).toBeUndefined();
  expect(calls[2]!.thread_ts).toBe('4.1');
  expect(result.ok).toBe(true);
});

test('notify() uses a single existing DM without an owner lookup', async () => {
  const { channel } = buildEngine();
  channel.mockWeb.setConversationListResult({
    ok: true,
    channels: [{ id: 'D999', is_im: true, user: 'U1' }],
  });
  channel.mockWeb.setPostMessageResult(okResult('9.1'));

  await channel.load();
  const sent = await channel.notify('Marvin is online');

  expect(sent).toBe(true);
  expect(channel.mockWeb.userInfoCalls).toEqual([]);
  expect(channel.mockWeb.postMessageCalls.length).toBe(1);
  expect(channel.mockWeb.postMessageCalls[0]!.channel).toBe('D999');
  expect(channel.mockWeb.postMessageCalls[0]!.blocks![1]!.text).toBe('Marvin is online');
});

test('notify() picks the primary owner DM when multiple DMs exist', async () => {
  const { channel } = buildEngine();
  channel.mockWeb.setConversationListResult({
    ok: true,
    channels: [
      { id: 'DONE', is_im: true, user: 'U1' },
      { id: 'DTWO', is_im: true, user: 'U2' },
    ],
  });
  channel.mockWeb.setUserInfoResult('U1', { ok: true, user: { id: 'U1', is_primary_owner: false } });
  channel.mockWeb.setUserInfoResult('U2', { ok: true, user: { id: 'U2', is_primary_owner: true } });
  channel.mockWeb.setPostMessageResult(okResult('9.2'));

  await channel.load();
  expect(await channel.notify('owner target')).toBe(true);
  expect(channel.mockWeb.postMessageCalls[0]!.channel).toBe('DTWO');
});

test('notify() skips when multiple DMs have no primary owner', async () => {
  const { channel } = buildEngine();
  channel.mockWeb.setConversationListResult({
    ok: true,
    channels: [
      { id: 'DONE', is_im: true, user: 'U1' },
      { id: 'DTWO', is_im: true, user: 'U2' },
    ],
  });
  channel.mockWeb.setUserInfoResult('U1', { ok: true, user: { id: 'U1', is_primary_owner: false } });
  channel.mockWeb.setUserInfoResult('U2', { ok: true, user: { id: 'U2', is_primary_owner: false } });
  channel.mockWeb.setPostMessageResult(okResult('9.3'));

  await channel.load();
  expect(await channel.notify('ambiguous')).toBe(false);
  expect(channel.mockWeb.postMessageCalls.length).toBe(0);
});

test('an incoming DM from the primary owner sets the notice target without conversations.list', async () => {
  const { channel } = buildEngine({ replies: [reply('hello')] });
  channel.mockWeb.setConversationListResult({ ok: false, error: 'missing_scope' });
  channel.mockWeb.setUserInfoResult('UOWNER', { ok: true, user: { id: 'UOWNER', is_primary_owner: true } });
  channel.mockWeb.setPostMessageResult(okResult('9.4'));

  await channel.load();
  await channel.mockSok.emit('message', {
    event: { text: 'hi', channel: 'D777', channel_type: 'im', user: 'UOWNER', ts: '1700000000.777' },
    body: {},
    ack: async () => {},
  });

  channel.mockWeb.postMessageCalls.length = 0;
  expect(await channel.notify('captured target')).toBe(true);
  expect(channel.mockWeb.postMessageCalls[0]!.channel).toBe('D777');
});

test('an incoming DM from another user does not set the notice target', async () => {
  const { channel } = buildEngine({ replies: [reply('hello')] });
  channel.mockWeb.setConversationListResult({ ok: false, error: 'missing_scope' });
  channel.mockWeb.setUserInfoResult('UGUEST', { ok: true, user: { id: 'UGUEST', is_primary_owner: false } });
  channel.mockWeb.setPostMessageResult(okResult('9.5'));

  await channel.load();
  await channel.mockSok.emit('message', {
    event: { text: 'hi', channel: 'D888', channel_type: 'im', user: 'UGUEST', ts: '1700000000.888' },
    body: {},
    ack: async () => {},
  });

  channel.mockWeb.postMessageCalls.length = 0;
  expect(await channel.notify('guest target')).toBe(false);
  expect(channel.mockWeb.postMessageCalls.length).toBe(0);
});

test('notify() returns false without a web client or DM target', async () => {
  const channel = buildChannel();
  expect(await channel.notify('not loaded')).toBe(false);

  channel.mockWeb.setConversationListResult({ ok: true, channels: [] });
  await channel.load();
  expect(await channel.notify('no DM')).toBe(false);
});

test('plan cards skip blank lines so no Slack text element is empty', async () => {
  const { channel, engine } = buildEngine();
  await channel.load();
  const posted = okResult('9.6');
  channel.mockWeb.setPostMessageResult(posted);

  const plan: Plan = {
    id: 'plan-blank-lines',
    title: 'run',
    tasks: [
      {
        id: 'step-1',
        title: 'first',
        status: 'in_progress',
        details: 'line one\n\nline two\n   \nline three',
      },
      {
        id: 'step-2',
        title: 'second',
        status: 'complete',
        output: '\n\nanswer\n\nmore\n\n',
      },
      {
        id: 'step-3',
        title: 'third',
        status: 'complete',
        details: '  \n ',
        output: '\n',
      },
    ],
  };

  const res = await channel.startPlan(plan, {
    role: 'assistant',
    content: 'run',
    group: 'C123',
    thread: '1700000000.001',
  } as Message);
  expect(res.ok).toBe(true);

  const tasks = planTasks(channel.mockWeb.postMessageCalls[0]!.blocks);
  const texts = (value: any): string[] =>
    (value?.elements || []).flatMap((section: any) => section.elements.map((el: any) => el.text));

  expect(texts(tasks[0]!.details)).toEqual(['line one', 'line two', 'line three']);
  expect(texts(tasks[1]!.output)).toEqual(['answer', 'more']);
  // whitespace-only content is omitted instead of sending an empty rich_text
  expect(tasks[2]!.details).toBeUndefined();
  expect(tasks[2]!.output).toBeUndefined();

  // slack rejects any text element shorter than one character
  for (const task of tasks) {
    for (const value of [task.details, task.output]) {
      for (const section of value?.elements || []) {
        expect(section.elements.every((el: any) => el.text.length > 0)).toBe(true);
      }
    }
  }

  rmSync(engine.work, { recursive: true, force: true });
});
