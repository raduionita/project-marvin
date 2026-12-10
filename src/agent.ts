import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';

import type Engine from './engine.js';
import logger from './logger.js';
import type { Channel, Chat, Message, Model, Reply, Result, RunEvent, Tool, ToolMeta } from './types.js';
import * as constants from './constants.js';
import { loadMemory } from './memory.js';
import { truncate, splitToolName, readError } from './helpers/index.js';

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

  // get a chat for this id: reuse the cached/persisted one, or create a new one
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
      logger.debug('[Agent.loadChat]', 'failed to load chat from disk:', err);
    }

    // new chat: identity + fixed rules only; date/time and memory are injected per turn
    const system: string = [this.identity, constants.IDENTITY_RULES].filter(Boolean).join('\n\n');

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

  // transient context: date/time and memory notes, injected per turn, never persisted
  private makeContext(): string {
    const lines = [
      '## Context',
      `- Date/Time: ${new Date().toUTCString()}`,
      `- Step budget: ${constants.DEFAULT_MAX_STEPS} per run (finish well before the limit)`,
    ];

    if (this.engine.config.settings.memory || this.memory) {
      const memory = loadMemory(this.engine, this.id);
      if (memory) {
        lines.push('', '## Memory', memory, '', 'Use the `memory_remember` tool to save durable facts.');
        logger.debug('[Agent.buildContext]', 'memory:', memory);
      }
    }

    return `[Auto-loaded context, not a user request]\n\n${lines.join('\n')}`;
  }

  // assemble the per-call list: context before the last user message, budget trailing (send-only, never persisted)
  private makeMessages(messages: Message[], context: string, step: number, maxSteps: number, deadline: number): Message[] {
    const remaining = Math.max(0, maxSteps - step);
    const left = deadline > 0 ? `, ~${Math.max(0, Math.ceil((deadline - Date.now()) / 60000))}m left` : '';
    const budgetText = remaining <= constants.RUN_FINAL_STEPS
      ? `- Budget: step ${step} of ${maxSteps}${left}. Final ${remaining} step(s) left: stop calling tools and give your best final answer now.`
      : `- Budget: step ${step} of ${maxSteps} (${remaining} left)${left}. Finish with a concrete answer well before the limit; prefer fewer, larger tool calls.`;
    const budget: Message = { role: 'user', content: `[Auto-loaded context, not a user request]\n\n${budgetText}` };

    const index = messages.findLastIndex((m) => m.role === 'user');
    if (index === -1) return [...messages, budget];

    return [
      ...messages.slice(0, index),
      { role: 'user', content: context },
      ...messages.slice(index),
      budget,
    ];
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

  // pack chat history: collapse closed turns and keep the total bounded (chunked HIGH -> LOW)
  packChat(chat: Chat): void {
    logger.debug('[Agent.packChat]', chat.id, chat.messages.length, 'messages');

    const messages = chat.messages;

    // split off the leading system message (always kept, never trimmed)
    const system = messages[0]?.role === 'system' ? messages[0] : undefined;
    const body = system ? messages.slice(1) : messages;

    // split into turns at each user message; anything before the first is junk
    const starts = body.reduce<number[]>((acc, m, i) => {
      if (m.role === 'user') acc.push(i);
      return acc;
    }, []);
    if (starts.length === 0) return;

    const turns = starts.map((start, i) => body.slice(start, starts[i + 1] ?? body.length));

    // stage 1: collapse closed turns to their user message + last assistant reply (tools stripped)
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

    // stage 2a: drop whole oldest turns down to LOW (only when HIGH is reached)
    if (total > constants.MAX_CHAT_MESSAGES_HIGH) {
      while (total > constants.MAX_CHAT_MESSAGES && closed.length > 0) {
        total -= closed.shift()!.length;
      }
    }

    // stage 2b: trim oldest assistant batches (never the last), HIGH-gated and down to LOW so a saturated loop doesn't shrink every step
    if (total > constants.MAX_CHAT_MESSAGES_HIGH) {
      while (total > constants.MAX_CHAT_MESSAGES) {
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
    }

    chat.messages = [...(system ? [system] : []), ...closed.flat(), ...active];

    // stage 3: drop tool results whose assistant tool call is no longer in the window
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
        const result = await instance.call(args, this, chat);

        // control tools (end_chat) are ours, not third-party content
        if (instance.meta.group === 'control') return result;

        // tool output is untrusted: mark the origin and bound the size
        const serialized = typeof result === 'string' ? result : JSON.stringify(result ?? null);
        return {
          untrusted: true,
          source: tool,
          content: truncate(serialized ?? '', constants.MAX_TOOL_RESULT_CHARS),
        };
      }

      // mcp tools (<mcpId>__<toolName>): fall back to a direct call when registered late
      const split = splitToolName(tool);
      const mcp = split ? this.engine.mcps[split.id] : undefined;
      if (mcp) {
        const result = await mcp.call(split!.name, args);
        const serialized = typeof result === 'string' ? result : JSON.stringify(result ?? null);
        return {
          untrusted: true,
          source: tool,
          content: truncate(serialized ?? '', constants.MAX_TOOL_RESULT_CHARS),
        };
      }
    } catch (err) {
      logger.warn('[Agent.callTool]', `failed=${tool} error=${(err as Error).message}`);
      return {tool: tool, error: (err as Error).message};
    }
    // not found
    logger.error('[Agent.callTool]', `tool ${tool} not found`);
    return {tool: tool, error: `tool ${tool} NOT found`};
  }

  // control tools (end_chat) drive the loop but never show in the run plan
  protected isControlTool(name: string): boolean {
    const tool = this.tools[name] || this.engine.tools[name];
    return tool?.meta.group === 'control';
  }

  // exec chat // agent loop
  async sendChat(chatId: string | undefined, message: string, memorize = true, maxSteps = constants.DEFAULT_MAX_STEPS, runTimeoutMs = 0, onEvent?: (event: RunEvent) => void | Promise<void>) : Promise<Result> {
    try {
      logger.info('[Agent.sendChat]', `chatId=${chatId} agent=${this.id}, message=${message.slice(0, 32)}`);

      // get chat from cache/store, or create a new one seeded with the system prompt
      const chat = this.loadChat(chatId);

      // load task input as user message
      chat.messages.push({ role: 'user', content: message.trim() });

      // snapshot the stable part once (date, memory); the step budget is added per call
      const context = this.makeContext();

      // AI loop: call model, execute tool calls, repeat until done
      let reply: Reply | undefined;
      let steps = 0;
      let ended = false;
      let truncated = false;
      let usage = chat.usage || 0;
      let empty = false;
      let controlStop = false;
      let finalAnswer = '';

      // cooperative run budget: checked before each model call
      const deadline = runTimeoutMs > 0 ? Date.now() + runTimeoutMs : 0;

      // optional progress observer (channels render the plan block from it)
      const emit = async (event: RunEvent) => {
        if (!onEvent) return;
        try {
          await onEvent(event);
        } catch (err) {
          logger.debug('[Agent.sendChat]', `progress observer failed: ${(err as Error).message}`);
        }
      };

      do {
        if (deadline && Date.now() >= deadline) {
          truncated = true;
          logger.warn('[Agent.sendChat]', `run timeout reached for ${this.id} after ${steps} step(s)`);
          break;
        }
        steps++;

        // progress: the step starts before the model call
        await emit({ step: steps, status: 'in_progress', title: 'Thinking…', details: `Step ${steps}` });

        // keep the chat history bounded (system message + last N messages)
        this.packChat(chat);

        // core AI call: context before the last user message, budget trailing; the transcript stays clean
        const messages: Message[] = this.makeMessages(chat.messages, context, steps, maxSteps, deadline);
        reply = await this.model.sendChat({ ...chat, messages });
        // count usage
        usage += reply.usage.completion + reply.usage.prompt;

        // control tools (end_chat) end the loop and never show on the card
        const calls = reply.message.tools || [];
        const content = reply.message.content?.trim() || '';
        const controlOnly = calls.length > 0 && calls.every(call => this.isControlTool(call.name));
        const stopCall = calls.find(call => (this.tools[call.name] || this.engine.tools[call.name])?.stop);
        const stopAnswer = controlOnly && stopCall && typeof stopCall.arguments?.answer === 'string'
          ? stopCall.arguments.answer.trim()
          : '';
        const resolved = content || stopAnswer;
        const stopping = Boolean(stopCall);
        const toolNames = calls.map(call => call.name).filter(name => !this.isControlTool(name));

        // empty when no content & no tools
        empty = resolved === '' && calls.length === 0;

        // persist assistant reply to chat history, using the end_chat answer when present
        chat.messages.push({ role: 'assistant', content: resolved, tools: reply.message.tools });

        ended = reply.stop || ended || empty;

        // card text is built for visible steps only, reused after the tools run
        let progressTitle = '';
        let progressDetails: string | undefined;

        // end_chat-only replies leave no step on the card; the answer posts as a reply
        if (controlOnly) {
          if (stopCall) {
            controlStop = true;
            finalAnswer = resolved;
          }
          await emit({ step: steps, status: 'complete', title: '', remove: true });
        } else {
          // progress: a short title says what this step decided
          const line = content.split('\n').find(part => part.trim())?.trim() || '';
          progressTitle = line
            ? truncate(line, constants.RUN_TITLE_MAX_CHARS)
            : toolNames.length
              ? truncate(`Using ${toolNames.join(', ')}`, constants.RUN_TITLE_MAX_CHARS)
              : `Step ${steps}`;
          progressDetails = [
            content ? truncate(content, constants.SLACK_PLAN_DETAILS_MAX_CHARS) : '',
            toolNames.length ? `tools: ${toolNames.join(', ')}` : '',
          ].filter(Boolean).join('\n') || undefined;

          await emit({
            step: steps,
            status: ended || stopping ? 'complete' : 'in_progress',
            title: progressTitle,
            details: progressDetails,
          });
        }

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

        // progress: tools for this step finished, so this loop step is done
        if (toolNames.length) {
          await emit({ step: steps, status: 'complete', title: progressTitle, details: progressDetails, output: 'done' });
        }

        // trim result, this can be really big
        logger.debug('[Agent.sendChat]', `ended=${ended}`, `step=#${steps}`, `tools=${reply.message.tools?.map(t => t.name)}`);
      } while ((!ended) && (steps < maxSteps));

      // a run that stopped at the step cap has a partial answer only
      if (!ended && steps >= maxSteps) {
        truncated = true;
        logger.warn('[Agent.sendChat]', `max steps reached for ${this.id}`);
      }

      // track usage
      chat.usage = usage;

      // save chat to cache
      this.saveChat(chatId, chat);

      // auto-memorize: summarize this chat via memory_remember (persistent chats only)
      if (memorize && chatId) await this.sendTool(chat, 'memory_remember');

      // end_chat-only runs publish its answer argument, never the empty message
      const content = controlStop ? finalAnswer : (reply?.message?.content || '').trim();
      logger.debug('[Agent.sendChat]', `chatId=${chatId} agent=${this.id}, reply=${content.slice(0, 32)}`);
      return { content, steps, usage, truncated, ...(controlStop ? { controlStop } : {}) };
    } catch (err) {
      logger.error('[Agent.sendChat]', `chatId=${chatId} agent=${this.id}`, readError(err));
      return { content: '', steps: 0, error: (err as Error).message };
    } 
  }

  // force one tool call (memory_remember) on a forked chat, so the saved transcript is never polluted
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

      // fork the chat: full history and the same tool list (cacheable prefix); tool_choice still forces the single tool
      const fork: Chat = {
        ...chat,
        messages: [
          ...chat.messages,
          { role: 'user', content: 'Summarize anything worth remembering from this conversation in one short note via the memory_remember tool. If nothing is worth remembering, do not call any tool.' },
        ],
        tools: chat.tools ?? [instance.meta],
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
