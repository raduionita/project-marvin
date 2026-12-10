import type Engine from "./engine";
import type { Agent } from './agent.js';
import logger from "./logger.js";

export type Mode = 'client' | 'server';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
export type Provider = 'openai' | 'anthropic' | 'google';
export type Thinking = 'enabled' | 'disabled';
export type Role = 'system' | 'user' | 'assistant' | 'tool';

export interface Config {
  settings: {
    name: string;
    host: string;
    port: number;
    apiToken?: string;
    memory?: boolean;
    // exit the process on uncaught exceptions / unhandled rejections so the
    // service manager can restart it (default true)
    exitOnError?: boolean;
    // check GitHub hourly and self-update (default true; disabled in tests)
    autoUpdate?: boolean;
  };
  channels: Record<string, {
    enabled?: boolean;
    [key: string]: any;
  }>;
  // mcp connectors (client): spawn command + args + env per server
  mcps: Record<string, {
    enabled?: boolean;
    command: string;
    args: string[];
    env?: Record<string, string>;
  }>;
  models: Record<string, {
    enabled: boolean;
    provider: Provider;
    model: string;
    baseUrl?: string;
    apiKey?: string;
  }>;
  agents: Record<string, {
    enabled: boolean;
    default?: boolean;
    model?: string;
    channels: Record<string, string>;
    // tool groups to load (group = Tool.meta.group, mcp tools use the mcp id).
    // empty = only the control group; the orchestrator always loads all tools.
    tools?: string[];
  }>;
  tasks: Record<string, {
    enabled: boolean;
    type?: TaskType;
    agent?: string;
    schedule: number;
    input?: string;
    // reuse the task's chat between runs (default false = stateless)
    continuous?: boolean;
    // per-run limits (clamped by the engine; defaults come from constants)
    maxSteps?: number;
    runTimeoutMs?: number;
    minContentChars?: number;
  }>;
}

export class Command {
  // shared logger (default-exported singleton from ./logger.js); see `setLoggerMode`
  // to flip the shared prefix/stripTags behavior, and `setDefaultOutput` to swap
  // the sink shared by every Logger (used by tests + the daemon).
  constructor(public engine: Engine, public args: string[], public readonly deamon: boolean = false) { }

  async exec(): Promise<void> { logger.debug(`[${this.constructor.name||'Command'}.exec]`); }
  async drop(): Promise<void> { logger.debug(`[${this.constructor.name||'Command'}.drop]`); }
}

export abstract class System {
  constructor(public readonly engine: Engine) { }

  abstract load(): Promise<void>;
  abstract drop(): Promise<void>;
}

export type ToolMeta = {
  type: string,
  // category used to group tools in the "## Available Tools" system prompt block
  group: string,
  function: {
    name: string,
    description: string,
    parameters: {
      type: string,
      properties: {
        [key: string]: {
          type: string,
          description: string,
          items?: {
            type: string,
            description?: string,
            enum?: string[]
          },
          enum?: string[]
        }
      },
      required?: string[]
    }
  }
};

export abstract class Tool {
  constructor(public engine: Engine) { }

  // there might be multiple tools that end the chat (end_chat, ask_question, etc.)
  public readonly stop: boolean = false;
  // tool descriptor
  public readonly meta: ToolMeta = { type: 'function', group: 'general', function: { name: 'stop', description: 'STOP', parameters: { type: 'object', properties: {}, required: [] } } };

  public abstract call(args: {[key:string]:any}, agent: Agent, chat: Chat): Promise<{[key:string]:any}>;
}

export interface ChannelMeta {
  name: string;
  arguments: { [key: string]: any };
};

// channel interface
export abstract class Channel {
  abstract meta: ChannelMeta;
  constructor(public engine: Engine) { }

  abstract load(): Promise<void>;
  abstract drop(): Promise<void>;

  abstract info(): Promise<{ groups: { [key: string]: string } }>;

  abstract sendMessage(message: Message): Promise<{ok:boolean, error:string|undefined, message?:string}>;

  // post an operational notice (startup, reload, update availability, ...) on
  // this channel. each channel decides where that notice belongs (for slack:
  // the app's own DM); false means the notice was not delivered.
  abstract notify(text: string): Promise<boolean>;

  // optional structured progress support (slack plan block). channels that do
  // not implement it return ok:false and callers fall back to sendMessage.
  startPlan(plan: Plan, message: Message): Promise<PlanResult> {
    return Promise.resolve({ ok: false, error: 'plan not supported' });
  }

  updatePlan(ref: PlanRef, plan: Plan): Promise<PlanResult> {
    return Promise.resolve({ ok: false, error: 'plan not supported' });
  }
}

// skill meta data, populated on engine load. The .md content itself is loaded
// dynamically (see skills/readSkill) and not kept in memory.
export interface Skill {
  // skill name = file name without extension (e.g. "meta", "tools")
  id: string;
  // human readable title (first # heading, falls back to id)
  title: string;
  // short description (first paragraph, falls back to "")
  description: string;
  // absolute path to the SKILL-NAME.md file
  file: string;
  // default: shipped in src/skills, custom: user created in ~/.marvin/skills
  source: 'default' | 'custom';
}

// model interface class
export abstract class Model {
  // model is enabled or disabled
  public enabled: boolean = true;
  // model is the default model for the agent
  public default: boolean = false;
  // model provider (openai, anthropic, google)
  public provider: Provider = 'openai';
  // model field refers to the LLM identifier.
  public model: string = 'gpt-4o-mini';
  // baseUrl is the url to the model provider's API endpoint
  public baseUrl: string = 'https://api.openai.com';
  // apiKey is the API key for the model provider
  public apiKey: string = 'NO_API_KEY';

  public temperature: number = 1.0;
  public topP: number = 0.95;
  public topK: number = 40;
  public maxTokens: number = 8192;
  public n: number = 1;
  public userId: string = 'user-id';
  public reasoning: string = 'high';
  constructor(public readonly engine: Engine, config: { [key: string]: any }) {
    Object.assign(this, config);
  }

  // sends messages to LLM model
  abstract sendChat(chat: Chat): Promise<Reply>;
}

// task keeps track of the setTimeout id, schedule
export type TaskType = 'task' | 'monitor' | 'sweep' | 'update';

// single unit of work for the agent ai loop
export interface Task {
  // same as id in tasks[id]
  id: string;
  // enabled=false = suspended for now
  enabled: boolean;
  // what the task does: prompt the LLM (input), watch the state (monitor), or clean up (sweep)
  type: TaskType;
  // agent
  agent?: Agent;
  // TODO: schedule to cron-like format
  schedule: number;
  // timeout = setTimeout()
  timeout: NodeJS.Timeout | null;
  // true while a run is in flight (guards against overlapping runs)
  running?: boolean;
  // task prompt for the LLM
  input?: string;
  // reuse the task's chat between runs (chatId = task-<agentId>-<taskId>)
  continuous?: boolean;
  // max AI steps for one run (clamped 1..100, default DEFAULT_MAX_STEPS)
  maxSteps?: number;
  // wall-clock budget for one run in ms (clamped 60s..1h, default 30min)
  runTimeoutMs?: number;
  // skip publishing when the result is shorter than this (default 0)
  minContentChars?: number;
}

// chat = message history + tools
export interface Chat {
  // used for cache retrieval, restore chat state and continue
  id: string;
  // title-descriptor of the chat, controlled by the LLM, written to describe what was talked about
  title: string;
  // thinking is enabled or disabled
  thinking: boolean;
  // messages is the chat history
  messages: Message[];
  // tools
  tools?: ToolMeta[];
  // tool (forced) call/choice
  call: 'auto' | 'none' | string;
  // userId is the user's id
  userId?: string;
  // last time this chat was used (for TTL eviction)
  updated?: number;
  // track usage
  usage?: number;
}

// multi-purpose (models, channels) message
export interface Message {
  role: Role;
  content: string;
  name?: string;
  group?: string;
  thread?: string;
  // id of the tool that this message is responding to (role=tool)
  toolId?: string;
  // tool_calls generated by the model, use this to execute tools
  tools?: {
    // id of the tool call, useful for .tool_call_id
    id: string;
    // name of the function call
    name: string;
    // arguments as a JSON, might be invalid
    arguments: {[key:string]:any};
  }[];
  // agent
  agent?: string;
  model?: string;
  usage?: number;
}

// LLM Model sendChat reply
export interface Reply {
  // chat completion id
  id: string;
  // something happened, you need to stop the AI loop
  stop: boolean;
  // finish reason, if stop is true, this is the reason
  finish?: string;
  // message, actual output of the model
  message: Message;
  // usage statistics for this completion request
  usage: {
    completion: number;
    prompt: number;
  };
}

// sendChat result
export interface Result {
  content: string;
  steps: number;
  error?: string;
  usage?: number;
  // true when the run stopped at maxSteps or its time budget, so the content
  // is a partial answer and must not be published as a finished result
  truncated?: boolean;
  // true when the loop ended through end_chat: an empty content is not an error
  controlStop?: boolean;
}

// structured run progress (one plan message per run, tasks per loop step)
export type PlanStatus = 'pending' | 'in_progress' | 'complete' | 'error';

export interface PlanTask {
  id: string;
  title: string;
  status: PlanStatus;
  details?: string;
  output?: string;
}

export interface Plan {
  // stable for the whole run (used as the slack block_id)
  id: string;
  title: string;
  tasks: PlanTask[];
}

// identifies an already posted plan message so it can be updated in place
export interface PlanRef {
  channel?: string;
  messageId: string;
}

export interface PlanResult {
  ok: boolean;
  error?: string;
  ref?: PlanRef;
}

// one agent loop step event, emitted by Agent.sendChat
export interface RunEvent {
  step: number;
  status: PlanStatus;
  title: string;
  details?: string;
  output?: string;
  // drop this step from the plan (control tools such as end_chat)
  remove?: boolean;
}
