import { join } from "path";
import { existsSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from "fs";

import logger, { archiveLogFile } from './logger.js';
import { listSystems, loadSystem } from "./systems";
import { Command, Config, Channel, Tool, Model, System, Task, Message, Skill, ToolMeta } from "./types";
import { Agent } from './agent.js';
import * as constants from './constants.js';
import { listInternalTools, listCustomTools } from "./tools/index.js";
import { listChannels } from "./channels/index.js";
import { Mcp, McpTool, makeMcpToolName } from "./mcp";
import { listSkills, loadSkill } from "./skills/index.js";
import { listModels } from "./models/index.js";
import type BrowserSystem from "./systems/browser.js";
import type HttpSystem from "./systems/http.js";
import type WatchSystem from "./systems/watch.js";
import { readVersion, formatNotification, mergeConfig, tryJsonParse } from './helpers/index.js';
import { execCommand } from './commands/index.js';
import { PlanRun, PlanTarget } from './plan.js';

export default class Engine {
  public state: 'none' | 'load' | 'exec' | 'drop' = 'none';
  // runtime pause: in-flight runs finish, no new runs are scheduled
  public paused: boolean = false;

  // config file watcher -> debounced, serialized reload
  public reloadTimer: ReturnType<typeof setTimeout> | null = null;
  public reloading: boolean = false;
  public reloadPending: boolean = false;

  // clone the defaults so one engine's in-place config edits (config_write,
  // tests) never leak into DEFAULT_CONFIG or other engine instances
  public config: Config = structuredClone(constants.DEFAULT_CONFIG) as Config;

  // TODO: later consider moving browser, http, watch (file watcher) to a separate group "systems"
  public systems: Record<string, System> = {};

  // channels, models, agents
  public channels: Record<string, Channel> = {};
  public models  : Record<string, Model> = {};
  public agents  : Record<string, Agent> = {};
  public tasks   : Record<string, Task> = {};
  
  public skills      : Record<string, Skill> = {};
  public tools       : Record<string, Tool> = {};
  public mcps        : Record<string, Mcp> = {};

  public prompt: string = '';

  // workspace (~/.marvin) data folder
  public work: string = process.env.HOME + '/.marvin';
  // root (~/) app folder
  public root: string = import.meta.dirname.replace(/\/src.*/, '');

  public isTest: boolean = process.env.NODE_ENV === 'test' || process.env.BUN_TEST === '1';
  public isDebug: boolean =  process.env.MARVIN_LOG_LEVEL === 'debug';

  async load() {
    logger.debug('[Engine.load]');

    if (this.state === 'load' || this.state === 'exec') {
      logger.error('[Engine.load]', 'engine, already loaded');
      return;
    }

    await this.scanProject();
    await this.loadSystems();
    await this.loadMcps();
    await this.loadTools();
    await this.loadChannels();
    await this.loadSkills();
    await this.loadModels();
    await this.loadAgents();
    await this.loadTasks();

    this.state = 'load';
  }

  async drop() {
    logger.debug('[Engine.drop]');

    if (this.state !== 'load' && this.state !== 'exec') {
      logger.error('[Engine.drop]', 'engine is not in the "exec" state, cannot stop');
      return;
    }

    this.state = 'drop';

    await this.dropAgents();
    await this.dropTasks();
    await this.dropModels();
    await this.dropChannels();
    await this.dropMcps();
    await this.dropSkills();
    await this.dropSystems();

    this.state = 'none';
  }

  async exec(notify = true) {
    logger.debug('[Engine.exec]', 'state:', this.state);

    // force load if not loaded
    if (this.state === 'none') {
      await this.load();
    }

    // continue only if loaded
    if (this.state !== 'load') {
      logger.error('[Engine.exec]', 'engine is not in the "load" state, cannot exec');
      return;
    }

    // a fresh exec (startup/reload) always resumes scheduling
    this.paused = false;

    // for each task, start setTimeout
    for (const [taskId, task] of Object.entries(this.tasks)) {
      this.schedule(task, task.schedule, taskId);
      logger.debug('[Engine.execAgents]', `task [${taskId}] (${task.type}) scheduled (${task.schedule}ms) (agent ${task.agent?.id})`);
    }

    this.state = 'exec';

    // tell every channel the engine is up (startup, post-update restart); a
    // config reload must not spam the owner on every marvin.json save
    if (notify) {
      const tasks = Object.values(this.tasks).filter(t => t.enabled).length;
      await this.sendNotification(formatNotification(
        readVersion(this.root),
        Object.keys(this.agents),
        { total: Object.keys(this.tasks).length, enabled: tasks },
      ));
    }
  }

  // stop scheduling new task runs; a run already in flight is allowed to finish
  pause(): boolean {
    if (this.state !== 'exec' || this.paused) return false;

    this.paused = true;
    for (const task of Object.values(this.tasks)) {
      if (task.timeout) clearTimeout(task.timeout);
      task.timeout = null;
    }

    logger.info('[Engine.pause]', 'tasks paused');
    return true;
  }

  // resume scheduling every task after a pause
  resume(): boolean {
    if (this.state !== 'exec' || !this.paused) return false;

    this.paused = false;
    for (const [taskId, task] of Object.entries(this.tasks)) {
      this.schedule(task, task.schedule, taskId);
    }

    logger.info('[Engine.resume]', 'tasks resumed');
    return true;
  }

  // current runtime state, for the http api / status command
  readStatus() {
    return {
      state: this.state,
      paused: this.paused,
      version: readVersion(this.root),
      tasks: Object.values(this.tasks).map(task => ({
        id: task.id,
        enabled: task.enabled,
        type: task.type,
        schedule: task.schedule,
      })),
    };
  }

  // best-effort notice on every loaded channel; a missing/broken channel must
  // never break a run, and the engine stays ignorant of channel specifics
  async sendNotification(text: string): Promise<boolean> {
    const channels = Object.entries(this.channels);
    if (!channels.length) {
      logger.debug('[Engine.sendNotification]', 'no channels loaded, skipping');
      return false;
    }

    const results = await Promise.all(channels.map(async ([name, channel]) => {
      if (typeof channel.notify !== 'function') {
        logger.warn('[Engine.sendNotification]', `channel ${name} does not support notifications`);
        return false;
      }

      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), constants.NOTIFY_TIMEOUT_MS);
      });

      try {
        const sent = await Promise.race([channel.notify(text), timeout]);
        if (!sent) logger.warn('[Engine.sendNotification]', `channel ${name} did not deliver the notice`);
        return sent;
      } catch (err) {
        logger.warn('[Engine.sendNotification]', `channel ${name} notice failed:`, (err as Error).message);
        return false;
      } finally {
        if (timer) clearTimeout(timer);
      }
    }));

    return results.some(Boolean);
  }

  // hourly update check: scheduling only, the update command owns the logic
  async execUpdateCheck(taskId: string) {
    logger.debug('[Engine.execUpdateCheck]', taskId);

    if (this.state !== 'exec' || this.paused) {
      logger.info('[Engine.execUpdateCheck]', `task ${taskId} skipped (assistant paused/not running)`);
      return;
    }

    const task = this.tasks[taskId];
    if (!task) return;
    if (task.running) return;

    task.running = true;

    try {
      await execCommand(this, 'update', ['auto']);
    } catch (err) {
      logger.warn('[Engine.execUpdateCheck]', 'update check failed:', (err as Error).message);
    } finally {
      task.running = false;
      if (this.tasks[taskId] === task && !this.paused) this.schedule(task, task.schedule, taskId);
    }
  }

  async scanProject() {
    logger.debug('[Engine.scanProject]');

    // create project/workspace folder (~/.marvin)
    const hpath = this.work;
    if (!existsSync(hpath)) {
      logger.error('[Engine.scanProject]', `missing ${hpath} folder`, 'please run "marvin install" again');
      return;
    }

    // agents folder (~/.marvin/agents)
    const apath = join(hpath, 'agents');
    if (!existsSync(apath)) {
      logger.error('[Engine.scanProject]', `missing ${apath} folder`, 'please run "marvin install" again');
      return;
    }

    // create ~/.marvin/MARVIN.md from constants (orchestrator identity)
    const mpath = join(hpath, 'MARVIN.md');
    if (!existsSync(mpath)) {
      logger.error('[Engine.scanProject]', `missing ${mpath} file`, 'please run "marvin install" again');
      return;
    }

    // create marvin.json if missing (~/.marvin/marvin.json)
    const cpath = join(hpath, 'marvin.json');
    if (!existsSync(cpath)) {
      logger.error('[Engine.scanProject]', `missing ${cpath} file`, 'please run "marvin install" again');
      return;
    }
  }

  async loadSystems() {
    logger.debug('[Engine.loadSystems]', 'loading systems...');

    const files = listSystems(this);
    for (const name of files) {
      try {
        if (this.systems[name]) continue;
        // register instance of System
        const instance = await loadSystem(this, name);
        await instance.load();
        this.systems[name] = instance;
        logger.info('[Engine.loadSystems]', `system "${name}" loaded`);
      } catch (err) {
        logger.error('[Engine.loadSystems]', `failed to load "${name}":`, err);
      }
    }

    logger.debug('[Engine.loadSystems]', `[${Object.keys(this.systems).join(',')}]`);
  }

  async loadTools() {
    logger.debug('[Engine.loadTools]', 'loading internal tools...');

    // internal marvin tools
    const files = listInternalTools(this);
    for (const file of files) {
      const name = file;
      try {
        if (this.tools[name]) continue;

        const Module = await import(`./tools/${name}.js`);
        const Class = Module.default;
        if (!Class || !(Class.prototype instanceof Tool)) {
          logger.error('[Engine.loadTools]', `"${file}" does not export a Tool class, skipping`);
          continue;
        }

        // register instance of Tool
        const instance = new Class(this);
        const meta = instance.meta as ToolMeta;
        this.tools[meta.function.name] = instance;
        logger.info('[Engine.loadTools]', `tool "${meta.function.name}" + [${meta.function.parameters.required?.join(',')}]`);
      } catch (err) {
        logger.error('[Engine.loadTools]', `failed to load "${file}":`, err);
      }
    }

    logger.debug('[Engine.loadTools]', 'loading custom tools...');

    // custom tools in the workspace (~/.marvin/tools)
    const cdir = join(this.work, 'tools');
    const cfiles = listCustomTools(this);
    for (const file of cfiles) {
      const name = file.replace('.ts', '');
      try {
        if (this.tools[name]) continue;

        const Module = await import(join(cdir, file));
        const Class = Module.default;
        if (!Class || !(Class.prototype instanceof Tool)) {
          logger.error('[Engine.loadTools]', `"${file}" does not export a Tool class, skipping`);
          continue;
        }

        // register instance of Tool
        const instance = new Class(this);
        const meta = instance.meta as ToolMeta;
        this.tools[meta.function.name] = instance;
        logger.info('[Engine.loadTools]', `tool "${meta.function.name}" + [${meta.function.parameters.required?.join(',')}]`);
      } catch (err) {
        logger.error('[Engine.loadTools]', `failed to load custom tool "${file}":`, err);
      }
    }

    logger.debug('[Engine.loadTools]', 'loading mcp tools...');

    // mcp tools: one Tool instance per server tool, so callers only use Engine.tools.
    // lazily connects servers registered but not loaded yet; internal and
    // custom tools win on name collisions.
    for (const [id, client] of Object.entries(this.mcps)) {
      try {
        if (!client.isLoaded) await client.load();
      } catch (err) {
        logger.warn('[Engine.loadTools]', `mcp "${id}" failed to connect:`, (err as Error).message);
        continue;
      }

      for (const tool of Object.values(client.tools)) {
        const name = makeMcpToolName(id, tool.name);
        if (this.tools[name]) continue;
        const instance = new McpTool(this, id, tool);
        const meta = instance.meta as ToolMeta;
        this.tools[name] = instance;
        logger.info('[Engine.loadTools]', `tool "${name}" + [${meta.function.parameters.required?.join(',')}]`);
      }
    }

    logger.debug('[Engine.loadTools]', `[${Object.keys(this.tools).join(',')}]`);
  }

  async loadChannels() {
    logger.debug('[Engine.loadChannels]', 'loading channels...');
    
    const files = listChannels(this);
    for (const [id, config] of Object.entries(this.config.channels)) {
      if (!config.enabled) continue;

      const file = files.find(f => f === id);
      if (!file) {
        logger.error('[Engine.loadChannels]', `no file for channel "${id}", skipping`);
        continue;
      }

      try {
        if (this.channels[id]) continue;

        const Module = await import(`./channels/${file}.js`);
        const Class = Module.default;
        // must be a Channel class
        if (!Class || !(Class.prototype instanceof Channel)) {
          logger.error('[Engine.loadChannels]', `"${file}" does not export a Channel class, skipping ${id}`);
          continue;
        }
        // register instance of Channel 
        const instance = new Class(this);
        await instance.load();
        this.channels[id] = instance;
        logger.info('[Engine.loadChannels]', `channel "${id}" loaded`);
      } catch (err) {
        logger.error('[Engine.loadChannels]', `failed to load "${id}":`, err);
      }
    }

    logger.debug('[Engine.loadChannels]', `[${Object.keys(this.channels).join(',')}]`);
  }

  // connects a single configured mcp server (spawn + initialize)
  async loadMcp(id: string, config: Config['mcps'][string]) {
    try {
      if (this.mcps[id]) return;
      const mcp = new Mcp(this, id, config);
      await mcp.load();
      this.mcps[id] = mcp;

      logger.info('[Engine.loadMcp]', `mcp "${id}" + [${Object.keys(mcp.tools).join(',')}]`);
    } catch (err) {
      logger.error('[Engine.loadMcp]', `failed to connect mcp "${id}":`, err);
    }
  }

  // connects the configured mcp servers (spawn + initialize)
  async loadMcps() {
    logger.debug('[Engine.loadMcps]', 'loading mcps...');

    for (const [id, config] of Object.entries(this.config.mcps || {})) {
      if (!config.enabled) continue;
      await this.loadMcp(id, config);
    }

    logger.debug('[Engine.loadMcps]', 'mcps:', `[${Object.keys(this.mcps).join(',')}]`);
  }

  async loadSkills() {
    logger.debug('[Engine.loadSkills]', 'loading skills...');

    // default skills shipped with marvin (src/skills), overridden by
    // custom workspace skills (~/.marvin/skills)
    const skills = listSkills(this);
    for (const id of skills) {
      try {
        const skill = loadSkill(this, id);
        this.skills[skill.id] = skill;
        logger.info('[Engine.loadSkills]', `skill "${skill.id}" loaded (${skill.source})`);
      } catch (err) {
        logger.error('[Engine.loadSkills]', `failed to load "${id}":`, err);
      }
    }

    logger.debug('[Engine.loadSkills]', `[${Object.keys(this.skills).join(',')}]`);
  }

  async loadModels() {
    logger.debug('[Engine.loadModels]', 'loading models...');

    // config models
    const files = listModels(this);
    for (const [modelId, config] of Object.entries(this.config.models)) {
      try {
        if (this.models[modelId]) continue;

        if (!config.enabled) {
          logger.warn('[Engine.loadModels]', `model "${modelId}" is disabled, skipping`);
          continue;
        }

        // only openai/anthropic/google are supported; default to openai
        const allowed = ['openai', 'anthropic', 'google'];
        const provider = allowed.includes(config.provider) ? config.provider : 'openai';
        if (provider !== config.provider) {
          logger.warn('[Engine.loadModels]', `unknown/missing provider "${config.provider}" for "${modelId}", defaulting to "openai"`);
        }

        const file = files.find(f => f === provider);
        if (!file) {
          logger.error('[Engine.loadModels]', `no file for provider ${provider}, skipping "${modelId}"`);
          continue;
        }

        // import the model provider
        const Module = await import(`./models/${provider}.js`);
        const Class = Module.default;

        // must be a Model class
        if (!Class || !(Class.prototype instanceof Model)) {
          logger.error('[Engine.loadModels]', `"${modelId}" does not export a Model class, skipping`);
          continue;
        }
        
        // save instance (needed by agents)
        const instance = new Class(this, { ...config, provider });
        this.models[modelId] = instance;

        logger.info('[Engine.loadModels]', `model "${modelId}" loaded (${provider} ${config.model})`);
      } catch (err) {
        logger.error('[Engine.loadModels]', `failed to load "${modelId}":`, err);
      }
    }

    // fallback model (if no other model is found)
    if (Object.keys(this.models).length === 0) {
      const modelId = 'fallback';

      try {
        // import the model provider
        const Module = await import(`./models/fallback.js`);
        const Class = Module.default;

        // must be a Model class
        if (!Class || !(Class.prototype instanceof Model)) {
          logger.error('[Engine.loadModels]', `"${modelId}" does not export a Model class!`);
          process.exit(1);
        }

        const instance = new Class(this, {provider: 'fallback', model: 'fallback'});
        this.models[modelId] = instance;

        // warn because fallback model is not a good idea, and does NOTHING
        logger.info('[Engine.loadModels]', `model "${modelId}" fallback`);
      } catch (err) {
        logger.error('[Engine.loadModels]', `failed to load "${modelId}":`, err);
      }
    }

    logger.debug('[Engine.loadModels]', `[${Object.keys(this.models).join(',')}]`);
  }

  // picks the tool subset for an agent from its configured groups. the control group is always included; empty groups = only control.
  pickTools(groups: string[]): Record<string, Tool> {
    // 1.0 renamed the infrastructure group "marvin" to "engine"; keep the old
    // name working so existing configs do not silently lose tools
    const wanted = new Set(groups.map(group => group === 'marvin' ? 'engine' : group));
    if (groups.some(group => group === 'marvin')) {
      logger.warn('[Engine.pickTools]', 'tool group "marvin" was renamed to "engine", please update marvin.json');
    }
    const picked: Record<string, Tool> = {};
    for (const [name, tool] of Object.entries(this.tools)) {
      if (tool.meta.group === 'control' || wanted.has(tool.meta.group)) {
        picked[name] = tool;
      }
    }
    for (const group of wanted) {
      if (!Object.values(picked).some(t => t.meta.group === group)) {
        logger.warn('[Engine.pickTools]', `unknown tool group "${group}", skipping`);
      }
    }
    return picked;
  }

  async loadAgents() {
    logger.debug('[Engine.loadAgents]', 'loading agents...');

    // type: orchestrator/supervisor
    if (!this.agents[this.config.settings.name]) {
      const marvinId = this.config.settings.name;
      
      // model: default or first
      const model = Object.values(this.models).find(m => m.enabled && m.default) || this.models[Object.keys(this.models)[0] as string]!;

      // load agent system prompt (~/.marvin/IDENTITY.md)
      let identity = constants.MARVIN_MD;
      if (existsSync(join(this.work, 'MARVIN.md'))) {
        identity = readFileSync(join(this.work, 'MARVIN.md'), 'utf8').trim();
      } else {
        logger.warn('[Engine.loadAgents]', `no MARVIN.md found for agent "${marvinId}", using default`);
      }

      // add ochestrator agent (always has all tools loaded)
      this.agents[marvinId] = new Agent(this, {
        id: marvinId,
        enabled: true,
        memory: this.config.settings.memory,
        identity: identity,
        channels: {},
        model: model,
        // live reference (not a copy): tools registered later (mcp reconnect,
        // late registration) must reach the orchestrator's schema too
        tools: this.tools,
      });

      logger.info('[Engine.loadAgents]',`agent "${marvinId}" loaded`);
    }

    // type: agent
    for (const [agentId, agent] of Object.entries(this.config.agents)) {
      if (this.agents[agentId]) continue;

      const model = this.models[agent.model || ''];
      if (!model) {
        logger.error('[Engine.loadAgents]', `model not found for agent "${agentId}": ${agent.model}`);
        continue;
      }

      // load agent system prompt (~/.marvin/agents/<agentId>/IDENTITY.md)
      let identity = constants.IDENTITY_MD;
      if (existsSync(join(this.work, 'agents', agentId, 'IDENTITY.md'))) {
        identity = readFileSync(join(this.work, 'agents', agentId, 'IDENTITY.md'), 'utf8').trim();
      } else {
        logger.warn('[Engine.loadAgents]', `no IDENTITY.md found for agent "${agentId}", using default`);
      }

      this.agents[agentId] = new Agent(this, {
        id: agentId,
        enabled: agent.enabled,
        memory: this.config.settings.memory,
        identity: identity,
        channels: agent.channels,
        model: model,
        tools: this.pickTools(agent.tools || []),
      });

      logger.info('[Engine.loadAgents]',`agent "${agentId}" loaded`);
    }

    logger.debug('[Engine.loadAgents]', `[${Object.keys(this.agents).join(',')}]`);
  }

  // loads tasks: the internal monitor/sweep tasks run on the orchestrator
  // agent, config tasks run on the agent referenced by task.agent
  async loadTasks() {
    logger.debug('[Engine.loadTasks]', 'loading tasks...');

    const marvinId = this.config.settings.name;
    const marvin = this.agents[marvinId];

    // internal tasks: monitor (state/health check) + sweep (evict idle chats)
    if (marvin) {
      this.tasks['monitor'] = {
        id: 'monitor',
        enabled: true,
        type: 'monitor',
        agent: marvin,
        schedule: constants.MONITOR_TASK_MS,
        timeout: null,
        maxSteps: 0,
        input: 'monitor',
      } as Task;

      logger.info('[Engine.loadTasks]', `task "monitor" created (agent ${marvinId})`);

      this.tasks['sweep'] = {
        id: 'sweep',
        enabled: true,
        type: 'sweep',
        agent: marvin,
        schedule: constants.SWEEP_TASK_MS,
        timeout: null,
        maxSteps: 0,
        input: 'sweep',
      } as Task;

      logger.info('[Engine.loadTasks]', `task "sweep" created (agent ${marvinId})`);

      // hourly release check + self-update (installed releases only)
      if (this.config.settings.autoUpdate !== false && !this.isTest) {
        this.tasks['update'] = {
          id: 'update',
          enabled: true,
          type: 'update',
          agent: marvin,
          schedule: constants.UPDATE_CHECK_MS,
          timeout: null,
          maxSteps: 0,
          input: 'update',
        } as Task;

        logger.info('[Engine.loadTasks]', `task "update" created (agent ${marvinId})`);
      }
    }

    // config tasks
    for (const [taskId, task] of Object.entries(this.config.tasks || {})) {
      this.postTask(taskId, task);
    }

    logger.debug('[Engine.loadTasks]', `[${Object.keys(this.tasks).join(',')}]`);
  }

  // create (or replace) one runtime task from its config entry and schedule it
  // when the engine is running (shared by loadTasks and `tasks add`)
  postTask(taskId: string, task: Config['tasks'][string]): Task | undefined {
    const marvinId = this.config.settings.name;
    const agent = this.agents[task.agent || marvinId];
    if (!agent) {
      logger.error('[Engine.registerTask]', `agent not found for task "${taskId}": ${task.agent || marvinId}, skipping`);
      return undefined;
    }

    // replacing a task must not leave its old timer running
    if (this.tasks[taskId]?.timeout) clearTimeout(this.tasks[taskId]!.timeout!);

    // config schedules are seconds (`tasks add`, marvin.json, docs); clamp
    // to 1s minimum so 0/negative values can never spin the timer
    const rawSchedule = Number(task.schedule);
    const scheduleSeconds = Number.isFinite(rawSchedule) && rawSchedule > 0
      ? Math.max(constants.TASK_SCHEDULE_MIN_SECONDS, Math.floor(rawSchedule))
      : constants.TASK_SCHEDULE_DEFAULT_SECONDS;
    const schedule = scheduleSeconds * 1000;
    let enabled = task.enabled;

    if (!Number.isFinite(rawSchedule) || rawSchedule <= 0) {
      logger.warn('[Engine.registerTask]', `task "${taskId}" has an invalid schedule, using ${scheduleSeconds}s`);
    }

    // task input: string prompt, file path, or TASK.md in the workspace
    let input = task.input;
    if (input && !input.endsWith('.md')) {
      // continue as is, input is a string
    } else if (input && existsSync(input)) {
      input = readFileSync(input, 'utf8').trim();
    } else if (existsSync(join(this.work, 'tasks', taskId, 'TASK.md'))) {
      input = readFileSync(join(this.work, 'tasks', taskId, 'TASK.md'), 'utf8').trim();
    }

    if (!input) {
      logger.warn('[Engine.registerTask]', `no input found for task "${taskId}", disabling`);
      enabled = false;
    }

    // optional per-run limits, clamped so a bad config can't hang the task
    // or spend the whole context budget in a single run
    const clamp = (value: number | undefined, min: number, max: number): number | undefined =>
      value === undefined ? undefined : Math.min(Math.max(Math.floor(value), min), max);

    const maxSteps = clamp(task.maxSteps, constants.TASK_MAX_STEPS_MIN, constants.TASK_MAX_STEPS_MAX);
    const runTimeoutMs = clamp(task.runTimeoutMs, constants.TASK_RUN_TIMEOUT_MIN_MS, constants.TASK_RUN_TIMEOUT_MAX_MS) ?? constants.TASK_RUN_TIMEOUT_MS;
    const minContentChars = clamp(task.minContentChars, constants.TASK_MIN_CONTENT_MIN, constants.TASK_MIN_CONTENT_MAX) ?? 0;

    // add task to the engine
    const runtime = {
      id: taskId,
      enabled: enabled,
      type: task.type || 'task',
      agent: agent,
      schedule: schedule,
      timeout: null,
      input: input,
      continuous: task.continuous === true,
      maxSteps: maxSteps,
      runTimeoutMs: runTimeoutMs,
      minContentChars: minContentChars,
    } as Task;

    this.tasks[taskId] = runtime;

    const extras = [
      task.continuous === true ? 'continuous' : '',
      maxSteps !== undefined ? `maxSteps ${maxSteps}` : '',
      minContentChars > 0 ? `minContent ${minContentChars}` : '',
    ].filter(Boolean).join(', ');

    logger.info('[Engine.registerTask]', `task "${taskId}" created (agent ${agent.id}${extras ? `, ${extras}` : ''})`);

    // a running engine schedules the task right away; `tasks add` in the CLI
    // runs before/without an engine, so the config watcher reloads the daemon
    if (this.state === 'exec' && !this.paused && runtime.enabled) {
      this.schedule(runtime, runtime.schedule, taskId);
    }

    return runtime;
  }

  // remove one runtime task (shared by `tasks drop`); the config entry is the
  // caller's concern, so this only stops and forgets the scheduled task
  dropTask(taskId: string): void {
    logger.debug('[Engine.dropTask]', taskId);
    const task = this.tasks[taskId];
    if (!task) return;

    if (task.timeout) clearTimeout(task.timeout);
    delete this.tasks[taskId];
  }

  async dropAgents() {
    logger.debug('[Engine.dropAgents]', 'dropping agents...');
    this.agents = {};
    logger.info('agents dropped');
  }

  async dropTasks() {
    logger.debug('[Engine.dropTasks]', 'dropping tasks...');
    for (const [taskId, task] of Object.entries(this.tasks)) {
      if (task.timeout) {
        logger.debug('[Engine.dropTasks]', `task "${taskId}" stopped`);
        clearTimeout(task.timeout);
      } else {
        logger.debug('[Engine.dropTasks]', `task ${taskId} not running, continuing`);
      }
    }
    this.tasks = {};
  }

  // persist the in-memory config to the workspace (single write path for
  // commands: tasks/agents/models/mcps/channels)
  saveConfig(): void {
    const cpath = join(this.work, 'marvin.json');
    writeFileSync(cpath, JSON.stringify(this.config, null, 2));
    logger.info(`config updated: ${cpath}`);
  }

  async dropModels() {
    logger.debug('[Engine.dropModels]', 'dropping models...');
    this.models = {};
    logger.info('models dropped');
  }

  async dropSkills() {
    logger.debug('[Engine.dropSkills]', 'dropping skills...');
    this.skills = {};
    logger.info('skills dropped');
  }

  // will detach and delete ALL channels from the engine
  async dropChannels() {
    logger.debug('[Engine.dropChannels]', 'dropping channels...');
    for (const [channelId, channel] of Object.entries(this.channels)) {
      try {
        logger.debug('[Engine.dropChannels]', `channel "${channelId}" dropped`);
        await channel.drop();
      } catch (err) {
        logger.error('[Engine.dropChannels]', `error detaching channel:`, err);
      }
    }
    this.channels = {};
  }

  // will detach and delete the channel from the engine
  async dropChannel(id: string) {
    logger.debug('[Engine.dropChannel]', id);
    if (this.channels[id]) {
      try {
        this.channels[id].drop();
        logger.debug('[Engine.dropChannel]', `channel "${id}" dropped`);
      } catch (err) {
        logger.error('[Engine.dropChannel]', `error detaching channel:`, err);
      }
      delete this.channels[id];
    }
  }

  // disconnects all mcp servers (kills their processes)
  async dropMcps() {
    logger.debug('[Engine.dropMcps]', 'dropping mcps...');
    for (const [id, client] of Object.entries(this.mcps)) {
      try {
        logger.debug('[Engine.dropMcps]', `mcp "${id}" dropped`);
        await client.drop();
      } catch (err) {
        logger.error('[Engine.dropMcps]', `error disconnecting mcp ${id}:`, err);
      }
    }
    this.mcps = {};
  }

  // disconnect and remove a single mcp server from the engine
  async dropMcp(id: string) {
    logger.debug('[Engine.dropMcp]', id);
    const client = this.mcps[id];
    if (client) {
      try {
        await client.drop();
        logger.debug('[Engine.dropMcp]', `mcp "${id}" dropped`);
      } catch (err) {
        logger.error('[Engine.dropMcp]', `error disconnecting mcp ${id}:`, err);
      }
      delete this.mcps[id];
    }
  }

  async dropSystems() {
    logger.debug('[Engine.dropSystems]', 'dropping systems...');
    for (const [name, system] of Object.entries(this.systems)) {
      try {
        logger.debug('[Engine.dropSystems]', `system "${name}" dropped`);
        await system.drop();
      } catch (err) {
        logger.error('[Engine.dropSystems]', `error detaching system:`, err);
      }
    }
    this.systems = {};
  }

  // schedule the next run of a task. always clears the pending timer first, so
  // a task can never end up with two live timers (and two overlapping runs).
  private schedule(task: Task, ms: number, taskId: string): NodeJS.Timeout {
    if (task.timeout) clearTimeout(task.timeout);

    let run: (taskId: string) => void;
    switch (task.type) {
      case 'monitor':
        run = this.execMonitor.bind(this);
        break;
      case 'sweep':
        run = this.execSweep.bind(this);
        break;
      case 'update':
        run = this.execUpdateCheck.bind(this);
        break;
      case 'task':
      default:
        run = this.execTask.bind(this);
        break;
    }

    task.timeout = setTimeout(run, ms, taskId);
    return task.timeout;
  }

  // drop and re-exec the engine; a reload never announces itself as "online"
  async execReload() {
    logger.debug('[Engine.execReload]');

    // pick up marvin.json changes (tasks add, manual edits) before rebuilding
    const cpath = join(this.work, 'marvin.json');
    if (existsSync(cpath)) {
      try {
        const data = tryJsonParse(readFileSync(cpath, 'utf8'));
        if (data) {
          this.config = mergeConfig(constants.DEFAULT_CONFIG as Config, data);
        } else {
          logger.warn('[Engine.execReload]', 'invalid marvin.json, keeping the current config');
        }
      } catch (err) {
        logger.error('[Engine.execReload]', 'failed to read marvin.json:', err);
      }
    }

    // drop in reverse order
    await this.drop();
    // re-load & in dependency order and exec
    await this.exec(false);
  }

  // a config write (tasks add, manual marvin.json edit) asks for a reload.
  // debounce bursts and serialize reloads so drop/exec cycles never interleave.
  requestReload(): void {
    if (this.reloadTimer) clearTimeout(this.reloadTimer);
    this.reloadTimer = setTimeout(() => {
      this.reloadTimer = null;
      void this.runReload();
    }, constants.WATCH_DEBOUNCE_MS);
  }

  protected async runReload(): Promise<void> {
    if (this.reloading) {
      this.reloadPending = true;
      return;
    }

    this.reloading = true;
    try {
      logger.info('[Engine.requestReload]', 'config changed, reloading');
      await this.execReload();
    } catch (err) {
      logger.error('[Engine.requestReload]', 'reload failed:', err);
    } finally {
      this.reloading = false;
      if (this.reloadPending) {
        this.reloadPending = false;
        this.requestReload();
      }
    }
  }

  // monitors the state: checks agents and tasks, then reschedules itself
  async execMonitor(taskId: string) {
    logger.debug('[Engine.execMonitor]', taskId);

    // check assistant state
    if (this.state !== 'exec' || this.paused) {
      logger.info('[Engine.execMonitor]', `task ${taskId} skipped (assistant NOT running)`);
      return;
    }

    // check if task exists
    const task = this.tasks[taskId];
    if (!task) {
      logger.error('[Engine.execMonitor]', `task ${taskId} NOT found`);
      return;
    }

    // a failing ping/reload must never kill the monitor chain
    try {
      // log agents and their tasks
      logger.info('[Engine.execMonitor]', `agents:`);
      for (const [agentId, agent] of Object.entries(this.agents)) {
        logger.info('[Engine.execMonitor]', `  ${agentId}:`);
        logger.info('[Engine.execMonitor]', `  - model: ${agent.model.model}`);
        logger.info('[Engine.execMonitor]', `  - channels: ${Object.keys(agent.channels)}`);
        logger.info('[Engine.execMonitor]', `  - tools: ${[...new Set(Object.values(agent.tools).map(t => t.meta.group))].join(',')}`);
      }

      logger.info('[Engine.execMonitor]', `tasks:`);
      for (const [taskId, task] of Object.entries(this.tasks)) {
        logger.info('[Engine.execMonitor]', `  ${taskId}`);
        logger.info('[Engine.execMonitor]', `  - agent: ${task.agent?.id}`);
        logger.info('[Engine.execMonitor]', `  - input: ${task.input?.slice(0, 32)}`);
        logger.info('[Engine.execMonitor]', `  - schedule: ${task.schedule}ms`);
      }

      // check mcp servers: ping each connection, reload the ones that fail
      logger.info('[Engine.execMonitor]', `mcps:`);
      for (const [mcpId, config] of Object.entries(this.config.mcps || {})) {
        if (!config.enabled) continue;

        const mcp = this.mcps[mcpId];
        const alive = mcp ? await mcp.ping() : false;

        logger.info('[Engine.execMonitor]', `  ${mcpId}:`);
        logger.info('[Engine.execMonitor]', `  - tools: ${mcp ? Object.keys(mcp.tools).length : 0}`);
        logger.info('[Engine.execMonitor]', `  - status: ${alive ? 'online' : 'offline'}`);

        if (alive) continue;

        // drop the dead connection (expired session, dead process) and
        // reconnect only this mcp
        logger.warn('[Engine.execMonitor]', `mcp "${mcpId}" is offline, reloading`);
        try {
          if (mcp) await this.dropMcp(mcpId);
        } catch (err) {
          logger.warn('[Engine.execMonitor]', `mcp "${mcpId}" drop failed:`, err);
        }
        try {
          await this.loadMcp(mcpId, config);
        } catch (err) {
          logger.error('[Engine.execMonitor]', `mcp "${mcpId}" reload failed:`, err);
        }
      }

      // check browser system: a crashed chromium process leaves a stale
      // cdp connection, so ping it and rebuild the whole system when dead
      const browser = this.systems['browser'] as BrowserSystem | undefined;
      if (browser) {
        let alive = false;
        try {
          alive = await browser.ping();
        } catch (err) {
          logger.warn('[Engine.execMonitor]', 'browser ping failed:', err);
        }

        logger.info('[Engine.execMonitor]', `browser:`);
        logger.info('[Engine.execMonitor]', `  - mode: ${browser.browserMode}`);
        logger.info('[Engine.execMonitor]', `  - status: ${alive ? 'online' : 'offline'}`);

        if (!alive && browser.browserMode !== 'none') {
          logger.warn('[Engine.execMonitor]', 'browser is offline, reloading');

          try {
            await browser.drop();
          } catch (err) {
            logger.warn('[Engine.execMonitor]', 'browser drop failed:', err);
          }

          delete this.systems['browser'];
          try {
            await this.loadSystems();
          } catch (err) {
            logger.error('[Engine.execMonitor]', 'browser reload failed:', err);
          }
        }
      }

      // check api system: a bind error or a socket failure leaves the server
      // closed, so rebuild the whole system when it is no longer listening
      const http = this.systems['http'] as HttpSystem | undefined;
      if (http) {
        const alive = http.ping();

        logger.info('[Engine.execMonitor]', `http:`);
        logger.info('[Engine.execMonitor]', `  - address: ${this.config.settings.host}:${this.config.settings.port}`);
        logger.info('[Engine.execMonitor]', `  - status: ${alive ? 'online' : 'offline'}`);

        if (!alive) {
          logger.warn('[Engine.execMonitor]', 'http API is offline, reloading');

          try {
            await http.drop();
          } catch (err) {
            logger.warn('[Engine.execMonitor]', 'http drop failed:', err);
          }

          delete this.systems['http'];
          try {
            await this.loadSystems();
          } catch (err) {
            logger.error('[Engine.execMonitor]', 'http reload failed:', err);
          }
        }
      }

      // check watch system: without a live watcher config changes are never
      // picked up, so rebuild it the same way
      const watcher = this.systems['watch'] as WatchSystem | undefined;
      if (watcher) {
        const alive = watcher.ping();

        logger.info('[Engine.execMonitor]', `watch:`);
        logger.info('[Engine.execMonitor]', `  - files: ${watcher.watchers.length}`);
        logger.info('[Engine.execMonitor]', `  - status: ${alive ? 'online' : 'offline'}`);

        if (!alive) {
          logger.warn('[Engine.execMonitor]', 'watch system is offline, reloading');

          try {
            await watcher.drop();
          } catch (err) {
            logger.warn('[Engine.execMonitor]', 'watch drop failed:', err);
          }

          delete this.systems['watch'];
          try {
            await this.loadSystems();
          } catch (err) {
            logger.error('[Engine.execMonitor]', 'watch reload failed:', err);
          }
        }
      }
    } catch (err) {
      logger.error('[Engine.execMonitor]', `monitor pass failed:`, err);
    } finally {
      if (this.tasks[taskId] === task && !this.paused) this.schedule(task, task.schedule, taskId);
    }
  }

  // removes cached chats idle for longer than the TTL, then reschedules itself
  async execSweep(taskId: string) {
    logger.debug('[Engine.execSweep]', taskId);

    // check assistant state
    if (this.state !== 'exec' || this.paused) {
      logger.info('[Engine.execSweep]', `task ${taskId} skipped (assistant NOT running)`);
      return;
    }

    // check if task exists
    const task = this.tasks[taskId];
    if (!task) {
      logger.info('[Engine.execSweep]', `task ${taskId} skipped (task not found)`);
      return;
    }

    // continuous tasks keep their chat while enabled; disabling or removing
    // the task lets the normal TTL cleanup reclaim it.
    const keep = new Set<string>();
    for (const task of Object.values(this.tasks)) {
      if (task.enabled && task.continuous && task.agent) {
        keep.add(`task-${task.agent.id}-${task.id}`);
      }
    }

    // remove cached chats idle for longer than the TTL (each agent owns its cache)
    const now = Date.now();
    let removed = 0;
    for (const agent of Object.values(this.agents)) {
      for (const [chatId, chat] of Object.entries(agent.cache)) {
        if (keep.has(chatId)) continue;
        if (now - (chat.updated || 0) > constants.CHAT_TTL_MS) {
          logger.debug('[Engine.execSweep]', `removing idle chat ${chatId}`);
          delete agent.cache[chatId];
          // also drop the persisted copy, so the chat is fully forgotten
          try { unlinkSync(join(this.work, 'chats', `${chatId}.json`)); } catch { }
          removed++;
        }
      }
    }

    // disk-only task chats (e.g. the agent/task is gone) are not in any cache;
    // reclaim the ones that outlived the TTL too
    try {
      const dir = join(this.work, 'chats');
      for (const file of readdirSync(dir)) {
        if (!file.startsWith('task-') || !file.endsWith('.json')) continue;
        const chatId = file.slice(0, -'.json'.length);
        if (keep.has(chatId)) continue;

        const filePath = join(dir, file);
        if (now - statSync(filePath).mtimeMs > constants.CHAT_TTL_MS) {
          unlinkSync(filePath);
          removed++;
        }
      }
    } catch { }

    logger.info('[Engine.execSweep]', `removed ${removed} idle chat(s), keeping ${keep.size} continuous chat(s)`);

    // systemd appends stdout/stderr to marvin.log; copy it to a timestamped
    // archive and rewrite the live file with only its most recent lines
    const archive = archiveLogFile(join(this.work, 'logs', 'marvin.log'));
    if (archive) logger.info('[Engine.execSweep]', `log archived to ${archive}`);

    // back off while there is nothing to reclaim, but stay bounded so a newly
    // idle chat is never left around for long; reset on a productive pass
    const next = Math.min(Math.max(task.schedule * 2, constants.SWEEP_MIN_MS), constants.SWEEP_MAX_MS);
    task.schedule = removed > 0 ? constants.SWEEP_MIN_MS : next;

    // re-schedule next execution (unless a reload replaced this task)
    if (this.tasks[taskId] === task && !this.paused) this.schedule(task, task.schedule, taskId);
  }

  // prompts the LLM with the task input, sends the result through channels, then reschedules
  async execTask(taskId: string) {
    logger.debug('[Engine.execTask]', taskId);

    // check assistant state
    if (this.state !== 'exec' || this.paused) {
      logger.warn('[Engine.execTask]', `task ${taskId} skipped (assistant NOT running)`);
      return;
    }

    // check if task exists
    const task = this.tasks[taskId];
    if (!task) {
      logger.info('[Engine.execTask]', `task ${taskId} skipped (task not found)`);
      return;
    }

    // a slow run must not be joined by the timer it scheduled itself
    if (task.running) {
      logger.warn('[Engine.execTask]', `task ${taskId} skipped (already running)`);
      return;
    }

    task.running = true;
    try {
      // check if task is enabled
      if (!task.enabled) {
        logger.info('[Engine.execTask]', `task ${taskId} skipped (task disabled)`);
        return;
      }

      // task must have an input
      if (!task.input) {
        logger.info('[Engine.execTask]', `task ${taskId} skipped (no input)`);
        return;
      }

      // check if agent exists
      const agent = task.agent;
      if (!agent) {
        logger.info('[Engine.execTask]', `task ${taskId} skipped (agent not found)`);
        return;
      }

      // check if agent is enabled
      if (!agent.enabled) {
        logger.info('[Engine.execTask]', `task ${taskId} skipped (agent disabled)`);
        return;
      }

      // continuous tasks keep their conversation across runs; stateless tasks
      // (default) start from a clean chat and never write one to disk.
      const chatId = task.continuous ? `task-${agent.id}-${taskId}` : undefined;

      // one plan message per run and configured channel: every loop step is a
      // task entry, and the final answer becomes the dedicated last entry
      const targets: PlanTarget[] = [];
      for (const [channelId, groupId] of Object.entries(agent.channels)) {
        const channel = this.channels[channelId];
        if (!channel) {
          logger.warn('[Engine.execTask]', `channel ${channelId} not found, skipping`);
          continue;
        }
        targets.push({ channel, group: groupId });
      }

      const plan = new PlanRun(`plan-${taskId}-${Date.now()}`, `${agent.id} · ${taskId}`, targets);

      // ! set task input as user message to LLM
      const result = await agent.sendChat(
        chatId,
        task.input,
        false,
        task.maxSteps ?? constants.DEFAULT_MAX_STEPS,
        task.runTimeoutMs ?? constants.TASK_RUN_TIMEOUT_MS,
        event => plan.handle(event),
      );

      if (result.error) {
        logger.error('[Engine.execTask]', `no result from sendChat for task ${taskId}:`, result.error);
        await plan.finish(undefined, result.error);
        return;
      }

      // publish guard: a task must never post a partial, empty, or too-short
      // result to the user as if it were finished work
      const content = (result.content || '').trim();
      const minContentChars = task.minContentChars ?? 0;

      let skipped = '';
      if (result.truncated) {
        skipped = 'hit its step/time limit';
      } else if (!content) {
        // end_chat without text or an answer is a clean stop, not a failed run
        if (result.controlStop) {
          logger.warn('[Engine.execTask]', `task ${taskId} stopped via end_chat with no answer, keeping the plan steps`);
          await plan.finish();
          return;
        }
        skipped = 'produced an empty result';
      } else if (content.length < minContentChars) {
        skipped = `result too short (${content.length} < ${minContentChars})`;
      }

      if (skipped) {
        logger.error('[Engine.execTask]', `task ${taskId} ${skipped}, skipping publish`);
        await plan.finish(undefined, skipped);
        return;
      }

      // on success the plan is the only output; fall back to a plain message
      // only when no structured plan could be posted
      if (await plan.finish(content)) {
        logger.info('[Engine.execTask]', `task ${taskId} published its plan`);
        return;
      }

      for (const target of targets) {
        try {
          // ! send message to the channel
          const reply = await target.channel.sendMessage({ role: 'assistant', content: content, group: target.group, agent: agent.id, model: agent.model?.model } as Message);
          if (!reply.ok) {
            logger.warn('[Engine.execTask]', `channel ${target.group} send failed, skipping`);
            continue;
          }

          logger.info('[Engine.execTask]', `message sent to channel ${target.group}`);
        } catch (err) {
          logger.error('[Engine.execTask]', `channel ${target.group} send failed:`, err);
        }
      }
    } catch (err) {
      // a failing run must never break the task chain: log and keep going
      logger.error('[Engine.execTask]', `task ${taskId} failed:`, err);
    } finally {
      task.running = false;
      if (this.tasks[taskId] === task && !this.paused) this.schedule(task, task.schedule, taskId);
    }
  }
}
