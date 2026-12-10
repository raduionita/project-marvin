import * as constants from './constants.js';
import logger from './logger.js';
import { delay, truncate } from './helpers/index.js';
import type { Channel, Message, Plan, PlanRef, RunEvent } from './types.js';

export interface PlanTarget {
  channel: Channel;
  group: string;
  thread?: string;
}

const STEP_PREFIX = 'step-';

// One plan message per run: the first step event posts it, every later step
// updates the same message (same block_id) in place. Success posts the final
// answer as a reply under that message; failure marks the active step.
export class PlanRun {
  public readonly plan: Plan;
  protected refs: (PlanRef | undefined)[];
  protected failed: boolean[];
  protected posted = false;
  protected dirty = false;
  protected running: Promise<void> | null = null;
  protected last = 0;
  protected closed = false;

  constructor(id: string, title: string, protected targets: PlanTarget[]) {
    this.plan = { id, title: truncate(title, constants.SLACK_PLAN_TITLE_MAX_CHARS), tasks: [] };
    this.refs = targets.map(() => undefined);
    this.failed = targets.map(() => false);
  }

  get started(): boolean {
    return this.posted;
  }

  // upsert the task for one loop step; never appends a duplicate step
  async handle(event: RunEvent): Promise<void> {
    if (this.closed) return;

    // control steps are dropped so end_chat never appears on the card
    if (event.remove) {
      const id = `${STEP_PREFIX}${event.step}`;
      const rest = this.plan.tasks.filter(t => t.id !== id);

      if (rest.length) {
        this.plan.tasks = rest;
      } else {
        // keep one completed row so the plan message stays valid and hosts the reply
        const task = this.plan.tasks.find(t => t.id === id);
        if (task) {
          task.title = 'Done';
          task.status = 'complete';
          delete task.details;
          delete task.output;
        }
      }

      void this.kick();
      return;
    }

    const task = this.plan.tasks.find(t => t.id === `${STEP_PREFIX}${event.step}`);
    if (task) {
      task.title = truncate(event.title, constants.SLACK_PLAN_TITLE_MAX_CHARS);
      task.status = event.status;
      if (event.details !== undefined) task.details = truncate(event.details, constants.SLACK_PLAN_DETAILS_MAX_CHARS);
      if (event.output !== undefined) task.output = truncate(event.output, constants.SLACK_PLAN_OUTPUT_MAX_CHARS);
    } else {
      this.plan.tasks.push({
        id: `${STEP_PREFIX}${event.step}`,
        title: truncate(event.title, constants.SLACK_PLAN_TITLE_MAX_CHARS),
        status: event.status,
        ...(event.details !== undefined ? { details: truncate(event.details, constants.SLACK_PLAN_DETAILS_MAX_CHARS) } : {}),
        ...(event.output !== undefined ? { output: truncate(event.output, constants.SLACK_PLAN_OUTPUT_MAX_CHARS) } : {}),
      });
      this.cap();
    }

    void this.kick();
  }

  // success: mark the active step complete and post the answer as a reply
  // under the plan message; failure marks the active step
  async finish(content?: string, error?: string): Promise<boolean> {
    this.closed = true;
    const answer = (content || '').trim();

    if (error) {
      const step = [...this.plan.tasks].reverse().find(t => t.id.startsWith(STEP_PREFIX));
      if (step) {
        step.status = 'error';
        step.output = truncate(error, constants.SLACK_PLAN_DETAILS_MAX_CHARS);
      }
    } else if (answer) {
      const step = [...this.plan.tasks].reverse().find(t => t.id.startsWith(STEP_PREFIX));
      if (step) step.status = 'complete';
    }

    if (!this.plan.tasks.length) return false;

    this.cap();
    await this.kick();

    // the final answer lives in the plan message's thread, never as a card task
    if (answer && !error) await this.reply(answer);

    // true when at least one plan message exists: even a partial fan-out must
    // not fall back to sendMessage and duplicate the result
    return this.posted;
  }

  // post the final answer under each posted plan message, best effort only
  protected async reply(answer: string): Promise<void> {
    for (let i = 0; i < this.targets.length; i++) {
      const target = this.targets[i]!;
      const ref = this.refs[i];
      if (this.failed[i] || !ref) continue;

      try {
        const message: Message = {
          role: 'assistant',
          content: answer,
          group: ref.channel || target.group,
          thread: ref.messageId,
        };
        const res = await target.channel.sendMessage(message);
        if (!res.ok) logger.warn('[PlanRun.reply]', `reply failed for ${target.group}: ${res.error}`);
      } catch (err) {
        logger.warn('[PlanRun.reply]', `channel ${target.group} failed:`, (err as Error).message);
      }
    }
  }

  // one coalesced writer: a single update in flight, the latest state wins
  protected kick(): Promise<void> {
    this.dirty = true;
    if (!this.running) {
      this.running = this.drain();
    }
    return this.running;
  }

  protected async drain(): Promise<void> {
    try {
      while (this.dirty) {
        this.dirty = false;

        const wait = this.last + constants.SLACK_PLAN_UPDATE_MIN_MS - Date.now();
        if (wait > 0) await delay(wait);

        await this.push();
        this.last = Date.now();
      }
    } finally {
      this.running = null;
      // work that arrived while the loop was finishing
      if (this.dirty) void this.kick();
    }
  }

  protected async push(): Promise<void> {
    // never post or update a plan with no visible steps
    if (!this.plan.tasks.length) return;

    const plan: Plan = { ...this.plan, tasks: this.plan.tasks.map(t => ({ ...t })) };

    for (let i = 0; i < this.targets.length; i++) {
      const target = this.targets[i]!;
      if (this.failed[i]) continue;

      try {
        const ref = this.refs[i];
        if (ref) {
          const res = await target.channel.updatePlan(ref, plan);
          if (!res.ok) logger.warn('[PlanRun.push]', `update failed for ${target.group}: ${res.error}`);
          continue;
        }

        const message: Message = { role: 'assistant', content: plan.title, group: target.group, thread: target.thread };
        const res = await target.channel.startPlan(plan, message);
        if (res.ok && res.ref) {
          this.refs[i] = res.ref;
          this.posted = true;
        } else {
          this.failed[i] = true;
          logger.warn('[PlanRun.push]', `start failed for ${target.group}: ${res.error}`);
        }
      } catch (err) {
        this.failed[i] = true;
        logger.warn('[PlanRun.push]', `channel ${target.group} failed:`, (err as Error).message);
      }
    }
  }

  // 50 tasks max: keep the newest steps, drop the oldest
  protected cap(): void {
    while (this.plan.tasks.length > constants.SLACK_PLAN_MAX_TASKS) {
      this.plan.tasks.shift();
    }
  }
}
