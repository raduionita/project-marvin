import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';

import type Engine from './engine.js';
import logger from './logger.js';
import type { Channel, Chat, Message, Model, Reply, Result, Tool, ToolMeta } from './types.js';
import * as constants from './constants.js';
import { loadMemory } from './memory.js';
import { truncate, splitMcpToolName as splitToolName, readError, injectContext } from './helpers/index.js';

// agent: an identity (system prompt) + a model + output channels. runs the AI loop (sendChat)
export class Agent {
  public id: string = '';
  // agent is enabled or disabled
  public enabled: boolean = true;
  // memory
  public memory?: boolean;
  // agent system prompt
  public identity: string = '';
  // inside the task, the agent will send messages through these channels to the user/owner
  public channels: Record<string, string> = {};
  // will use this model to communicate with the LLMs
  public model!: Model;
  // tools assigned to this agent (subset of engine.tools by group, control always included)
  public tools: Record<string, Tool> = {};
  // chat cache (chatId: chat), swept by the engine's execSweep task
  public cache: Record<string, Chat> = {};

  // shared logger (default-exported singleton from ./logger.js)
  constructor(public engine: Engine, config: { [key: string]: any } = {}) {
    Object.assign(this, config);
  }

  // get a chat for this id: reuse the cached/persisted one, or create a new
  // chat seeded with the identity-only system prompt
  loadChat(chatId: string | undefined): Chat {
    logger.debug('[Agent.loadChat]', chatId);

    try {
      // try from cache or disk
      if (chatId) {
        const cached = this.cache[chatId];
        if (cached) {
          cached.updated = Date.now();
          return cached;
        }

        const file = join(this.engine.work, 'chats', `${chatId}.json`);
        if (existsSync(file)) {
          // load from disk, then re-cache
          const chat = JSON.parse(readFileSync(file, 'utf-8')) as Chat;
          chat.updated = Date.now();
          this.cache[chatId] = chat;
          return chat;
        }
      }
    } catch (err) {
      logger.debug('[Agent.makeChat]', 'failed to load chat from disk:', err);
    }

    // or make a new chat
    return this.makeChat(chatId);
  }

  // make new chat seeded with the system prompt (identity only)
  makeChat(chatId: string | undefined): Chat {
    logger.debug('[Agent.makeChat]', chatId);

    // identity only: date/time and memory are injected per turn as a transient
    // user block, so the system prompt stays stable and cacheable
    const system: string = this.identity || '';

    return {
      id      : chatId || '',
      messages: [{ role: 'system', content: system }],
      thinking: false,
      userId  : '',
      tools   : Object.values(this.tools).map(t => t.meta),
      call    : 'auto',
      updated : Date.now(),
    } as Chat;
  }

  // transient context block: fresh date/time every turn plus the latest memory
  // notes. injected into a fork of the chat, never persisted.
  private buildContext(): string {
    const lines = ['## Context', `- Date/Time: ${new Date().toUTCString()}`];

    if (this.engine.config.settings.memory || this.memory) {
      const memory = loadMemory(this.engine, this.id);
      if (memory) {
        lines.push('', '## Memory', memory, '', 'Use the `remember` tool to save durable facts.');
        logger.debug('[Agent.buildContext]', 'memory:', memory);
      }
    }

    return `[Auto-loaded context, not a user request]\n\n${lines.join('\n')}`;
  }

  // save chat to cache (and persist it to ~/.marvin/chats/<chatId>.json)
  saveChat(chatId: string | undefined, chat: Chat): void {
    logger.debug('[Agent.saveChat]', `chatId=${chatId}`);

    if (!chatId) return;
    chat.updated = Date.now();
    this.cache[chatId] = chat;

    try {
      mkdirSync(join(this.engine.work, 'chats'), { recursive: true });
      writeFileSync(join(this.engine.work, 'chats', `${chatId}.json`), JSON.stringify(chat), 'utf-8');
    } catch (err) {
      logger.error('[Agent.saveChat]', 'failed to persist chat:', err);
    }
  }

  // pack chat history: collapse closed conversations, then keep the total
  // bounded (system + turns). eviction is chunked (HIGH -> LOW) so the history
  // prefix stays stable between evictions and remains cache-friendly.
  packChat(chat: Chat): void {
    logger.debug('[Agent.packChat]', chat.id, chat.messages.length, 'messages');

    const messages = chat.messages;

    // split off the leading system message (always kept, never trimmed)
    const system = messages[0]?.role === 'system' ? messages[0] : undefined;
    const body = system ? messages.slice(1) : messages;

    // split into turns at every user message; anything before the first user
    // message is junk (orphan tool results) and is dropped
    const starts = body.reduce<number[]>((acc, m, i) => {
      if (m.role === 'user') acc.push(i);
      return acc;
    }, []);
    if (starts.length === 0) return;

    const turns = starts.map((start, i) => body.slice(start, starts[i + 1] ?? body.length));

    // stage 1: collapse every closed turn (user .. just before the next user)
    // to its user message + last assistant reply, stripping tools/results
    const closed = turns.slice(0, -1).map((turn) => {
      const user = turn[0]!;
      const lastAssistant = [...turn].reverse().find((m) => m.role === 'assistant');
      if (!lastAssistant) return [user];

      const { tools, ...rest } = lastAssistant;
      return [user, rest];
    });

    // active conversation: last user message + everything after it
    let active = turns[turns.length - 1]!;

    const count = (groups: Message[][]) => groups.reduce((n, group) => n + group.length, 0);
    let total = (system ? 1 : 0) + count(closed) + active.length;

    // stage 2a: drop whole oldest turns until the chat is back at LOW. only
    // triggered at HIGH, so the prefix changes roughly every few turns.
    if (total > constants.MAX_CHAT_MESSAGES_HIGH) {
      while (total > constants.MAX_CHAT_MESSAGES && closed.length > 0) {
        total -= closed.shift()!.length;
      }
    }

    // stage 2b: the active turn alone can exceed HIGH (e.g. a long tool loop).
    // trim its oldest assistant batches (assistant + tool results), never the
    // last assistant batch.
    while (total > constants.MAX_CHAT_MESSAGES_HIGH) {
      const firstAssistant = active.findIndex((m) => m.role === 'assistant');
      if (firstAssistant === -1) break;

      // the batch runs until the next assistant message (exclusive)
      let batchEnd = firstAssistant + 1;
      while (batchEnd < active.length && active[batchEnd]!.role !== 'assistant') batchEnd++;

      // keep at least the last assistant batch
      if (!active.slice(batchEnd).some((m) => m.role === 'assistant')) break;

      total -= batchEnd - firstAssistant;
      active = [...active.slice(0, firstAssistant), ...active.slice(batchEnd)];
    }

    chat.messages = [...(system ? [system] : []), ...closed.flat(), ...active];

    // stage 3: drop tool results whose assistant tool call is no longer in the
    // window (APIs reject orphan tool messages)
    const calls = new Set<string>();
    const cleaned: Message[] = [];
    for (const message of chat.messages) {
      if (message.role === 'assistant') {
        for (const call of message.tools || []) calls.add(call.id);
      }
      if (message.role === 'tool' && (!message.toolId || !calls.has(message.toolId))) continue;
      cleaned.push(message);
    }
    chat.messages = cleaned;
  }

  // tool call: prefer the agent's own tools, fall back to engine tools with a warning
  async callTool(tool: string, args: {[key:string]:any}, chat: Chat) : Promise<{[key:string]:any}> {
    logger.info('[Agent.callTool]', tool, JSON.stringify(args).slice(0, 128));

    try {
      const instance = this.tools[tool] || (() => {
        const fallback = this.engine.tools[tool];
        if (fallback) logger.warn('[Agent.callTool]', `tool ${tool} not in agent "${this.id}" tools, using engine tool`);
        return fallback;
      })();
      if (instance) {
        // ! tool call
        return await instance.call(args, this, chat);
      }

      // mcp tools (<mcpId>__<toolName>) registered in Engine.tools;
      // fall back to a direct server call when the mcp connected after loadTools
      const split = splitToolName(tool);
      const mcp = split ? this.engine.mcps[split.id] : undefined;
      if (mcp) {
        return await mcp.call(split!.name, args);
      }
    } catch (err) {
      logger.warn('[Agent.callTool]', `failed=${tool} error=${(err as Error).message}`);
      return {tool: tool, error: (err as Error).message};
    }
    // not found
    logger.error('[Agent.callTool]', `tool ${tool} not found`);
    return {tool: tool, error: `tool ${tool} NOT found`};
  }

  // exec chat // agent loop
  async sendChat(chatId: string | undefined, message: string, memorize = true) : Promise<Result> {
    try {
      logger.info('[Agent.sendChat]', `chatId=${chatId} agent=${this.id}, message=${message.slice(0, 32)}`);

      // get chat from cache/store, or create a new one seeded with the system prompt
      const chat = this.loadChat(chatId);

      // load task input as user message
      chat.messages.push({ role: 'user', content: message.trim() });

      // snapshot the transient context once: a tool (remember) running mid-loop
      // must not shift the block under the model
      const context = this.buildContext();

      // AI loop: call model, execute tool calls, repeat until done
      let reply: Reply;
      let steps = 0;
      let ended = false;
      let usage = chat.usage || 0;
      let empty = false;
      do {
        steps++;

        // keep the chat history bounded (system message + last N messages)
        this.packChat(chat);

        // ! AI call // core of the AI loop: call model, execute tool calls, repeat until done
        // inject the transient context right before the last user message; the
        // real transcript (and what gets persisted) stays clean.
        const messages = injectContext(chat.messages, context);
        reply = await this.model.sendChat({ ...chat, messages });
        // count usage
        usage += reply.usage.completion + reply.usage.prompt;
        // empty when no content & no tools
        empty = reply.message.content?.trim() === '' && reply.message.tools?.length === 0;

        // persist assistant reply to chat history
        chat.messages.push({ role: 'assistant', content: reply.message.content?.trim() || '', tools: reply.message.tools });

        ended = reply.stop || ended || empty;
        // execute any tool calls (engine tools, mcp __ tools via callTool)
        for (const call of reply.message.tools || []) {
          logger.debug('[Agent.sendChat]', `executing tool: ${call.name}`, JSON.stringify(call.arguments).slice(0, 64));
          const tool = this.tools[call.name] || this.engine.tools[call.name];
          if (tool?.stop) {
            ended = true;
            chat.messages.push({role: 'tool', content: JSON.stringify({ ended: true }), toolId: call.id});
          } else if (ended) {
            // tools after end_chat / stop are skipped, but their ids still need an answer
            chat.messages.push({role: 'tool', content: JSON.stringify({ skipped: true }), toolId: call.id});
          } else {
            // ! tool call - delegated to callTool which handles (engine and mcp) tools
            let result = await this.callTool(call.name, call.arguments, chat);
            // add tool call to chat history, truncating huge results
            chat.messages.push({role: 'tool', content: JSON.stringify(result), toolId: call.id});
            // send an update to the channel
          }
        }

        // trim result, this can be really big
        logger.debug('[Agent.sendChat]', `ended=${ended}`, `step=#${steps}`, `tools=${reply.message.tools?.map(t => t.name)}`);
      } while ((!ended) && (steps < constants.DEFAULT_MAX_STEPS));

      // warn if max steps reached
      if (steps >= constants.DEFAULT_MAX_STEPS) {
        logger.warn('[Agent.sendChat]', `max steps reached for ${this.id}`);
      }

      // track usage
      chat.usage = usage;

      // save chat to cache
      this.saveChat(chatId, chat);

      // auto-memorize: force a single remember call summarizing this chat.
      // stateless chats (tasks) have no conversation to summarize, and task
      // context must not crowd the agent-wide memory, so they skip it.
      if (memorize && chatId) await this.sendTool(chat, 'remember');

      logger.debug('[Agent.sendChat]', `chatId=${chatId} agent=${this.id}, reply=${reply?.message?.content?.slice(0, 32)}`);
      return { content: (reply?.message?.content || '').trim(), steps: steps, usage: usage };
    } catch (err) {
      logger.error('[Agent.sendChat]', `chatId=${chatId} agent=${this.id}`, readError(err));
      return { content: '', steps: 0, error: (err as Error).message };
    } 
  }

  // force a single tool call: ask the LLM to summarize this chat and
  // persist it via the tool (currently only remember is supported).
  // runs on a forked chat so the saved transcript is never polluted.
  // returns true when something was memorized.
  async sendTool(chat: Chat, tool: string) : Promise<boolean> {
    logger.debug('[Agent.sendTool]', `chatId=${chat.id} agent=${this.id} tool=${tool}`);

    // auto-memorize only when memory is enabled
    if (!(this.engine.config.settings.memory || this.memory)) {
      return false;
    }

    try {
      const instance = this.tools[tool] || this.engine.tools[tool];
      if (!instance) {
        logger.warn('[Agent.sendTool]', `tool ${tool} not found, skipping auto-memorize`);
        return false;
      }

      // fork the chat: full history for context, but only the forced tool exposed
      const fork: Chat = {
        ...chat,
        messages: [
          ...chat.messages,
          { role: 'user', content: 'Summarize anything worth remembering from this conversation in one short note via the remember tool. If nothing is worth remembering, do not call any tool.' },
        ],
        tools: [instance.meta],
        call: tool,
      };

      const reply = await this.model.sendChat(fork);
      const call = reply.message.tools?.find(t => t.name === tool);
      if (!call) {
        logger.debug('[Agent.sendTool]', `model made no ${tool} call, nothing memorized`);
        return false;
      }

      const result = await this.callTool(call.name, call.arguments || {}, chat);
      if (result?.error) {
        logger.warn('[Agent.sendTool]', `tool ${tool} failed: ${result.error}`);
        return false;
      }
      return true;
    } catch (err) {
      logger.warn('[Agent.sendTool]', `auto-memorize failed: ${(err as Error).message}`);
      return false;
    }
  }
}
