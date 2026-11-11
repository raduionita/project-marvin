import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';

import type Engine from './engine.js';
import logger from './logger.js';
import type { Channel, Chat, Message, Model, Reply, Result, Tool, ToolMeta } from './types.js';
import * as constants from './constants.js';
import { loadMemory } from './memory.js';
import { truncate, splitMcpToolName as splitToolName, readError } from './helpers/index.js';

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
  // chat seeded with the system prompt (identity + memory)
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

  // make new chat seeded with the system prompt (identity + memory)
  makeChat(chatId: string | undefined): Chat {
    logger.debug('[Agent.makeChat]', chatId);

    let system: string = this.identity;
        system += '\n\n---';

    {
      system += '\n\n';
      system += '## Context\n';
      system += ' - Date/Time:' + (new Date()).toUTCString();
      // last run?
      // trigger?
    } // state / world state

    {
      // auto-inject the latest memory notes so the agent keeps cross-run
      // context (facts, preferences, progress)
      if (this.engine.config.settings.memory || this.memory) {
        const memory = loadMemory(this.engine, this.id);
        if (memory) {
          system += '\n\n';
          system += '## Memory\n';
          system += memory + '\n';
          system += 'These memories were auto-loaded. Use the remember tool to save new durable facts.';
          logger.debug('[Agent.makeChat]', 'memory:', memory);
        }
      }
    } // memories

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

  // pack chat history: collapse closed conversations, trim the active one when over cap
  packChat(chat: Chat): void {
    logger.debug('[Agent.packChat]', chat.id, chat.messages.length, 'messages');

    const messages = chat.messages;

    // split off the leading system message (always kept, never trimmed)
    const system = messages[0]?.role === 'system' ? messages[0] : undefined;
    const body = system ? messages.slice(1) : messages;

    // find the user messages that start each conversation
    const userIdx = body.reduce<number[]>((acc, m, i) => (m.role === 'user' ? [...acc, i] : acc), []);

    // stage 1: collapse every closed conversation (user .. just before the next user)
    // to its user message + last assistant reply, stripping tool calls and tool results
    const packed: Message[] = [];
    if (userIdx.length > 1) {
      for (let u = 0; u < userIdx.length - 1; u++) {
        // from #u user message to next user message
        const segment = body.slice(userIdx[u]!, userIdx[u + 1]!);
        // find the last assistant message in the segment
        const lastAssistant = [...segment].reverse().find((m) => m.role === 'assistant');
        // add user message
        packed.push(segment[0]!);
        // if there is an assistant message, add the rest
        if (lastAssistant) {
          const { tools, ...rest } = lastAssistant;
          packed.push(rest);
        }
      }
    }

    // active conversation: last user message + everything after it
    // (with a single conversation the whole body is active, leading messages included)
    const activeStart = userIdx.length > 1 ? userIdx[userIdx.length - 1]! : 0;
    let active = body.slice(activeStart);

    // stage 2: trim the active conversation only when the chat is at/over the cap,
    // removing the first assistant batch (assistant + its tool results) at a time
    while ((system ? 1 : 0) + active.length >= constants.MAX_CHAT_MESSAGES) {
      const firstAssistant = active.findIndex((m) => m.role === 'assistant');
      if (firstAssistant === -1) break;
      // the batch runs until the next assistant message (exclusive)
      let batchEnd = firstAssistant + 1;
      // find the next assistant message
      while (batchEnd < active.length && active[batchEnd]!.role !== 'assistant')
        batchEnd++;
      // never remove the last assistant batch: system + user + last exchange must survive
      if (active.slice(batchEnd).some((m) => m.role === 'assistant')) {
        // continue to reduce the active [] until there's no more assistant messages after
        active = [...active.slice(0, firstAssistant), ...active.slice(batchEnd)];
      } else {
        // is no more assistant messages after the batch, stop = found the last batch
        break;
      }
    }

    chat.messages = system ? [system, ...packed, ...active] : [...packed, ...active];

    // TODO
    // drop tool messages left without their assistant tool_calls parent right
    // after the trim point: APIs reject tool responses with no matching
    // tool_calls message before them
    // let keep = chat.messages[0]?.role === 'system' ? 1 : 0;
    // let scan = keep; // = 1
    // while (scan < chat.messages.length && chat.messages[scan]!.role === 'tool') scan++;
    // if (scan > keep) chat.messages = [...chat.messages.slice(0, keep), ...chat.messages.slice(scan)];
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
  async sendChat(chatId: string | undefined, message: string) : Promise<Result> {
    try {
      logger.info('[Agent.sendChat]', `chatId=${chatId} agent=${this.id}, message=${message.slice(0, 32)}`);

      // get chat from cache/store, or create a new one seeded with the system prompt
      const chat = this.loadChat(chatId);

      // load task input as user message
      chat.messages.push({ role: 'user', content: message.trim() });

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
        reply = await this.model.sendChat(chat);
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

      // auto-memorize: force a single remember call summarizing this chat
      await this.sendTool(chatId, 'remember');

      logger.debug('[Agent.sendChat]', `chatId=${chatId} agent=${this.id}, reply=${reply?.message?.content?.slice(0, 32)}`);
      return { content: (reply?.message?.content || '').trim(), steps: steps, usage: usage };
    } catch (err) {
      logger.error('[Agent.sendChat]', `chatId=${chatId} agent=${this.id}`, readError(err));
      return { content: '', steps: 0, error: (err as Error).message };
    } 
  }

  // force a single tool call: ask the LLM to summarize this chat and
  // persist it via the tool (currently only remember is supported).
  // resolves the chat via loadChat so it can be called from anywhere
  // with just a chatId; runs on a forked chat so the saved transcript
  // is never polluted. returns true when something was memorized.
  async sendTool(chatId: string | undefined, tool: string) : Promise<boolean> {
    logger.debug('[Agent.sendTool]', `chatId=${chatId} agent=${this.id} tool=${tool}`);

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

      const chat = this.loadChat(chatId);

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
