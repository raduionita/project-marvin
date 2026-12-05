import { confirm, editor, input, number, select } from '../terminal.js';
import { existsSync, mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';

import { Command } from "../types";
import logger from '../logger.js';
import * as constants from '../constants.js';

// `marvin tasks [command]` add/list tasks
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
      break;
      case 'list':
        await this.execList();
      break;
      case 'add':
        await this.execAdd();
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
}
