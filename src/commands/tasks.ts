import { confirm, editor, input, number, select } from '../terminal.js';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';

import { Command } from "../types";
import logger from '../logger.js';
import * as constants from '../constants.js';

// time units offered by the duration picker (schedule + run timeout)
type DurationUnit = 's' | 'm' | 'h';

const DURATION_UNITS: { name: string; value: DurationUnit; seconds: number }[] = [
  { name: 'seconds', value: 's', seconds: 1 },
  { name: 'minutes', value: 'm', seconds: 60 },
  { name: 'hours', value: 'h', seconds: 3600 },
];

// `90s`, `30m`, `2h` - used by the prompts and the edit summary
function formatDuration(seconds: number): string {
  if (seconds % 3600 === 0) return `${seconds / 3600}h`;
  if (seconds % 60 === 0) return `${seconds / 60}m`;
  return `${seconds}s`;
}

// the largest unit that expresses the current duration without a remainder
function defaultUnit(seconds: number): DurationUnit {
  if (seconds % 3600 === 0) return 'h';
  if (seconds % 60 === 0) return 'm';
  return 's';
}

// commands that exit a picker without changing anything
function isCancel(value: string | undefined): boolean {
  return ['cancel', 'none', 'quit'].includes((value || '').trim().toLowerCase());
}

// `marvin tasks [command]` add/list/edit/drop tasks
export default class TasksCommand extends Command {
  async exec() {
    logger.debug('[TasksCommand.exec]');

    const cmd = this.args[0] || 'help';
    switch (cmd) {
      default:
        logger.warn('[TasksCommand.exec]', 'unknown command: tasks', cmd);
      case 'help':
        logger.info('usage: marvin tasks [command]');
        logger.info('commands:');
        logger.info('  help    ', 'show this help');
        logger.info('  list    ', 'list tasks');
        logger.info('  add     ', 'add a task interactively');
        logger.info('  edit    ', 'edit a task interactively');
        logger.info('  drop    ', 'drop a task interactively');
      break;
      case 'list':
        await this.execList();
      break;
      case 'add':
        await this.execAdd();
      break;
      case 'edit':
        await this.execEdit();
      break;
      case 'drop':
        await this.execDrop();
      break;
    }
  }

  // `marvin tasks list`
  async execList() {
    logger.debug('[TasksCommand.execList]');

    const tasks = this.engine.config.tasks || {};
    if (Object.keys(tasks).length === 0) {
      logger.info('  no tasks configured');
      return;
    }
    for (const [taskId, task] of Object.entries(tasks)) {
      const extras = [
        task.continuous ? 'continuous' : '',
        task.maxSteps ? `maxSteps: ${task.maxSteps}` : '',
        task.runTimeoutMs && task.runTimeoutMs !== constants.TASK_RUN_TIMEOUT_MS ? `runTimeout: ${Math.round(task.runTimeoutMs / 1000)}s` : '',
        task.minContentChars ? `minContent: ${task.minContentChars}` : '',
      ].filter(Boolean).join(', ');

      logger.info(`  - ${taskId} (agent: ${task.agent || this.engine.config.settings.name}, enabled: ${task.enabled}, schedule: ${task.schedule}s${extras ? `, ${extras}` : ''})`);
    }
  }

  // `marvin tasks add [agentId] [taskId]` // add a task interactively
  async execAdd() {
    logger.debug('[TasksCommand.execAdd]', 'adding a task...');

    // ask for agentId (defaults to the orchestrator, or the first configured agent)
    const agentIds = Object.keys(this.engine.config.agents);
    if (agentIds.length === 0) {
      logger.error('[TasksCommand.execAdd]', 'no agents configured, please run "marvin agents add" first');
      return;
    }

    const marvin = this.engine.config.settings.name;
    const defaultAgent = agentIds.includes(marvin) ? marvin : agentIds[0]!;
    const taskAgent = this.args[1] || await select({
      message: `Select agent (default "${defaultAgent}"):`,
      choices: agentIds.map(id => ({ name: id, value: id })),
      default: defaultAgent,
    });
    if (!this.engine.config.agents[taskAgent!] && taskAgent !== marvin) {
      logger.error('[TasksCommand.execAdd]', `agent "${taskAgent}" not found`, 'available agents:', agentIds.join(', '));
      return;
    }

    // ask for taskId
    const taskId = this.args[2]! || await input({
      message: 'Enter task name (e.g. my-task):',
      required: true,
      pattern: /^[a-zA-Z0-9_-]+$/,
      patternError: 'invalid task name (use a-z, 0-9, _ and -)',
    });
    if (!taskId || !/^[a-zA-Z0-9_-]+$/.test(taskId)) {
      logger.error('[TasksCommand.execAdd]', 'invalid task name (use a-z, 0-9, _ and -):', taskId);
      return;
    }
    if (this.engine.config.tasks?.[taskId]) {
      logger.warn('[TasksCommand.execAdd]', `task "${taskId}" already exists`);
      return;
    }

    // ask for the task prompt (multi-line markdown), saved to tasks/<taskId>/TASK.md
    const taskInput = await editor({ message: 'Write the task prompt input inside the editor:', default: '', postfix: '.md' });

    // ask for schedule (in seconds)
    const taskSchedule = (await number({
      message: `Enter schedule in seconds (default ${constants.TASK_SCHEDULE_DEFAULT_SECONDS}):`,
      default: constants.TASK_SCHEDULE_DEFAULT_SECONDS,
      min: constants.TASK_SCHEDULE_MIN_SECONDS,
    })) ?? constants.TASK_SCHEDULE_DEFAULT_SECONDS;
    if (!Number.isFinite(taskSchedule) || taskSchedule < constants.TASK_SCHEDULE_MIN_SECONDS) {
      logger.error('[TasksCommand.execAdd]', `invalid schedule, must be at least ${constants.TASK_SCHEDULE_MIN_SECONDS} second(s)`);
      return;
    }

    // keep the conversation between runs? (default: stateless task)
    const continuous = await confirm({
      message: 'Keep the conversation between runs? (continuous)',
      default: false,
    });

    // per-run limits (blank = default)
    const maxSteps = await number({
      message: `Max AI steps per run (default ${constants.DEFAULT_MAX_STEPS}):`,
      default: constants.DEFAULT_MAX_STEPS,
      min: constants.TASK_MAX_STEPS_MIN,
      max: constants.TASK_MAX_STEPS_MAX,
    });
    const runTimeoutSec = await number({
      message: `Max run time in seconds (default ${constants.TASK_RUN_TIMEOUT_MS / 1000}):`,
      default: constants.TASK_RUN_TIMEOUT_MS / 1000,
      min: constants.TASK_RUN_TIMEOUT_MIN_MS / 1000,
      max: constants.TASK_RUN_TIMEOUT_MAX_MS / 1000,
    });
    const minContentChars = await number({
      message: 'Skip publishing results shorter than (characters, default 0):',
      default: 0,
      min: constants.TASK_MIN_CONTENT_MIN,
      max: constants.TASK_MIN_CONTENT_MAX,
    });

    logger.log('');

    // persist the task prompt to tasks/<taskId>/TASK.md
    let ppath: string = '';
    if (taskInput) {
      ppath = join(this.engine.work, 'tasks', taskId, 'TASK.md');
      mkdirSync(join(this.engine.work, 'tasks', taskId), { recursive: true });
      writeFileSync(ppath, taskInput + '\n');
    }

    // register the task in config (tools come from the agent's tool groups)
    this.engine.config.tasks = this.engine.config.tasks || {};
    const taskConfig: NonNullable<typeof this.engine.config.tasks>[string] = {
      enabled: true,
      agent: taskAgent,
      schedule: taskSchedule,
      continuous,
    };

    // only persist non-default limits, so the config stays readable
    if (maxSteps && maxSteps !== constants.DEFAULT_MAX_STEPS) taskConfig.maxSteps = maxSteps;
    if (runTimeoutSec && runTimeoutSec * 1000 !== constants.TASK_RUN_TIMEOUT_MS) taskConfig.runTimeoutMs = runTimeoutSec * 1000;
    if (minContentChars) taskConfig.minContentChars = minContentChars;

    this.engine.config.tasks[taskId] = taskConfig;

    // persist to marvin.json
    this.engine.saveConfig();

    // a running engine schedules it now; a short-lived CLI process has no
    // loaded agents, so the marvin.json watcher reloads the daemon and
    // schedules the task there
    if (this.engine.state === 'exec') {
      this.engine.postTask(taskId, taskConfig);
    } else {
      logger.info('[TasksCommand.execAdd]', 'the running daemon picks the task up via the marvin.json watcher');
    }

    logger.info(`task "${taskId}" configured for agent "${taskAgent}" (schedule: ${taskSchedule}s ${ppath ? `, prompt saved to ${ppath}` : ''}`);
  }

  // `marvin tasks edit [taskId]` // edit a task interactively
  async execEdit() {
    logger.debug('[TasksCommand.execEdit]', 'editing a task...');

    try {
      const tasks = this.engine.config.tasks || {};
      const taskIds = Object.keys(tasks);
      if (taskIds.length === 0) {
        logger.warn('[TasksCommand.execEdit]', 'no tasks configured, please run "marvin tasks add" first');
        return;
      }

      // pick the task (or take it from args)
      const taskId = this.args[1] || await select({
        message: 'Select task to edit:',
        choices: [
          ...taskIds.map(id => ({ name: id, value: id })),
          { name: 'cancel', value: '' },
        ],
      });
      if (!taskId || isCancel(taskId)) {
        logger.info('[TasksCommand.execEdit]', 'cancelled');
        return;
      }

      const current = tasks[taskId];
      if (!current) {
        logger.error('[TasksCommand.execEdit]', `task "${taskId}" not found in config`);
        return;
      }

      // ask for the agent (current pre-selected, defaults like `tasks add`)
      const agentIds = Object.keys(this.engine.config.agents || {});
      if (agentIds.length === 0) {
        logger.error('[TasksCommand.execEdit]', 'no agents configured, please run "marvin agents add" first');
        return;
      }
      const marvin = this.engine.config.settings.name;
      const defaultAgent = current.agent && agentIds.includes(current.agent)
        ? current.agent
        : (agentIds.includes(marvin) ? marvin : agentIds[0]!);
      const taskAgent = await select({
        message: `Select agent (default "${defaultAgent}"):`,
        choices: agentIds.map(id => ({ name: id, value: id })),
        default: defaultAgent,
      });

      // the prompt: an inline `input` wins over TASK.md in the engine, so edit
      // whichever one is in use; a blank editor result keeps the current text
      const inline = typeof current.input === 'string' ? current.input : '';
      const ppath = join(this.engine.work, 'tasks', taskId, 'TASK.md');
      let prompt = inline;
      if (!prompt && existsSync(ppath)) prompt = readFileSync(ppath, 'utf8').trim();

      const edited = await editor({
        message: 'Edit the task prompt inside the editor (an empty file keeps the current one):',
        default: prompt,
        postfix: '.md',
      });
      const taskInput = (edited || '').trim();

      // ask for the schedule (seconds, picked as seconds/minutes/hours)
      const scheduleMs = await this.pickDuration(
        'Schedule',
        current.schedule * 1000,
        constants.TASK_SCHEDULE_MIN_SECONDS * 1000,
      );
      const taskSchedule = Math.round(scheduleMs / 1000);

      // enabled + continuity (current pre-selected)
      const enabled = await confirm({
        message: 'Keep the task enabled?',
        default: current.enabled !== false,
      });
      const continuous = await confirm({
        message: 'Keep the conversation between runs? (continuous)',
        default: current.continuous === true,
      });

      // per-run limits (current pre-selected; setting the default clears it)
      const maxSteps = await number({
        message: `Max AI steps per run (default ${constants.DEFAULT_MAX_STEPS}):`,
        default: current.maxSteps ?? constants.DEFAULT_MAX_STEPS,
        min: constants.TASK_MAX_STEPS_MIN,
        max: constants.TASK_MAX_STEPS_MAX,
      });
      const runTimeoutMs = await this.pickDuration(
        'Max run time',
        current.runTimeoutMs ?? constants.TASK_RUN_TIMEOUT_MS,
        constants.TASK_RUN_TIMEOUT_MIN_MS,
        constants.TASK_RUN_TIMEOUT_MAX_MS,
      );
      const minContentChars = await number({
        message: 'Skip publishing results shorter than (characters, default 0):',
        default: current.minContentChars ?? 0,
        min: constants.TASK_MIN_CONTENT_MIN,
        max: constants.TASK_MIN_CONTENT_MAX,
      });

      // validate everything before writing, so a bad answer leaves the config intact
      if (!Number.isFinite(taskSchedule) || taskSchedule < constants.TASK_SCHEDULE_MIN_SECONDS) {
        logger.error('[TasksCommand.execEdit]', `invalid schedule, must be at least ${constants.TASK_SCHEDULE_MIN_SECONDS} second(s)`);
        return;
      }
      const steps = maxSteps ?? constants.DEFAULT_MAX_STEPS;
      if (!Number.isFinite(steps) || steps < constants.TASK_MAX_STEPS_MIN || steps > constants.TASK_MAX_STEPS_MAX) {
        logger.error('[TasksCommand.execEdit]', `invalid maxSteps, must be between ${constants.TASK_MAX_STEPS_MIN} and ${constants.TASK_MAX_STEPS_MAX}`);
        return;
      }
      if (!Number.isFinite(runTimeoutMs) || runTimeoutMs < constants.TASK_RUN_TIMEOUT_MIN_MS || runTimeoutMs > constants.TASK_RUN_TIMEOUT_MAX_MS) {
        logger.error('[TasksCommand.execEdit]', `invalid run timeout, must be between ${constants.TASK_RUN_TIMEOUT_MIN_MS / 1000}s and ${constants.TASK_RUN_TIMEOUT_MAX_MS / 1000}s`);
        return;
      }
      const minContent = minContentChars ?? 0;
      if (!Number.isFinite(minContent) || minContent < constants.TASK_MIN_CONTENT_MIN || minContent > constants.TASK_MIN_CONTENT_MAX) {
        logger.error('[TasksCommand.execEdit]', `invalid minContentChars, must be between ${constants.TASK_MIN_CONTENT_MIN} and ${constants.TASK_MIN_CONTENT_MAX}`);
        return;
      }

      // register the task in config (tools come from the agent's tool groups)
      const taskConfig: NonNullable<typeof this.engine.config.tasks>[string] = {
        ...current,
        enabled,
        agent: taskAgent,
        schedule: taskSchedule,
        continuous,
      };

      // persist the prompt where the task actually reads it from
      let promptPath = '';
      if (inline) {
        if (taskInput && taskInput !== inline) taskConfig.input = taskInput;
      } else if (taskInput && taskInput !== prompt) {
        mkdirSync(join(this.engine.work, 'tasks', taskId), { recursive: true });
        writeFileSync(ppath, taskInput + '\n');
        promptPath = ppath;
      }

      // only persist non-default limits, so the config stays readable
      delete taskConfig.maxSteps;
      delete taskConfig.runTimeoutMs;
      delete taskConfig.minContentChars;
      if (steps !== constants.DEFAULT_MAX_STEPS) taskConfig.maxSteps = steps;
      if (runTimeoutMs !== constants.TASK_RUN_TIMEOUT_MS) taskConfig.runTimeoutMs = runTimeoutMs;
      if (minContent) taskConfig.minContentChars = minContent;

      this.engine.config.tasks![taskId] = taskConfig;

      // persist to marvin.json
      this.engine.saveConfig();

      // a running engine reschedules now; a short-lived CLI process relies on
      // the marvin.json watcher reloading the daemon
      if (this.engine.state === 'exec') {
        this.engine.postTask(taskId, taskConfig);
      } else {
        logger.info('[TasksCommand.execEdit]', 'the running daemon picks the changes up via the marvin.json watcher');
      }

      logger.info(`task "${taskId}" updated (agent: ${taskAgent}, schedule: ${formatDuration(taskSchedule)}, ${enabled ? 'enabled' : 'disabled'}${promptPath ? `, prompt saved to ${promptPath}` : ''})`);
    } catch (error) {
      logger.error('[TasksCommand.execEdit]', 'error:', error);
    }
  }

  // `marvin tasks drop [taskId]` // drop a task interactively
  async execDrop() {
    logger.debug('[TasksCommand.execDrop]');

    const tasks = this.engine.config.tasks || {};
    const taskIds = Object.keys(tasks);
    if (taskIds.length === 0) {
      logger.warn('[TasksCommand.execDrop]', 'no tasks configured');
      return;
    }

    // cancel/none/quit can be passed as the task name or picked below
    if (isCancel(this.args[1])) {
      logger.info('[TasksCommand.execDrop]', 'cancelled');
      return;
    }

    const taskId = this.args[1] || await select({
      message: 'Select task to drop:',
      choices: [
        ...taskIds.map(id => ({ name: id, value: id })),
        { name: 'cancel', value: '' },
      ],
    });
    if (!taskId || isCancel(taskId)) {
      logger.info('[TasksCommand.execDrop]', 'cancelled');
      return;
    }

    // should exist
    if (!tasks[taskId]) {
      logger.warn('[TasksCommand.execDrop]', `task "${taskId}" not found in config`);
      return;
    }

    const ok = await confirm({
      message: `Drop task "${taskId}" and its saved prompt?`,
      default: false,
    });
    if (!ok) {
      logger.info('[TasksCommand.execDrop]', 'cancelled');
      return;
    }

    // stop the task right away when a loaded engine runs this command
    this.engine.dropTask(taskId);

    // remove the config entry and its saved prompt
    delete this.engine.config.tasks![taskId];
    rmSync(join(this.engine.work, 'tasks', taskId), { recursive: true, force: true });

    // persist to marvin.json
    this.engine.saveConfig();

    if (this.engine.state !== 'exec') {
      logger.info('[TasksCommand.execDrop]', 'the running daemon picks the removal up via the marvin.json watcher');
    }

    logger.info(`task "${taskId}" dropped`);
  }

  // ask for a duration as <number> <unit>; values are in milliseconds so the
  // same helper serves the schedule (stored as seconds) and the run timeout
  async pickDuration(message: string, currentMs: number, minMs: number, maxMs?: number): Promise<number> {
    const currentSec = Math.max(1, Math.round(currentMs / 1000));
    const unit = await select({
      message: `${message} — unit (current: ${formatDuration(currentSec)}):`,
      choices: DURATION_UNITS.map(u => ({ name: u.name, value: u.value })),
      default: defaultUnit(currentSec),
    });
    const picked = DURATION_UNITS.find(u => u.value === unit) ?? DURATION_UNITS[0]!;

    const currentValue = Number((currentMs / 1000 / picked.seconds).toFixed(2));
    const value = await number({
      message: `${message} in ${picked.name} (current: ${currentValue}):`,
      default: currentValue,
      min: Number((minMs / 1000 / picked.seconds).toFixed(2)),
      ...(maxMs === undefined ? {} : { max: Number((maxMs / 1000 / picked.seconds).toFixed(2)) }),
    });

    // an untouched picker keeps the exact stored value (no rounding drift)
    if (unit === defaultUnit(currentSec) && value === currentValue) return currentMs;

    return Math.round((value ?? currentValue) * picked.seconds * 1000);
  }
}
