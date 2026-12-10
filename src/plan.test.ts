import { test, expect } from 'bun:test';
import { PlanRun } from './plan.js';
import { Channel, Message, Plan, PlanRef } from './types.js';
import * as constants from './constants.js';

function snapshot(plan: Plan): Plan {
  return JSON.parse(JSON.stringify(plan));
}

function fakeChannel(options: { failStart?: boolean; failReply?: boolean } = {}) {
  const starts: Plan[] = [];
  const updates: Plan[] = [];
  const replies: Message[] = [];
  const channel = {
    startPlan: async (plan: Plan) => {
      starts.push(snapshot(plan));
      return options.failStart
        ? { ok: false, error: 'invalid_blocks' }
        : { ok: true, ref: { channel: 'C1', messageId: 'm1' } };
    },
    updatePlan: async (_ref: PlanRef, plan: Plan) => {
      updates.push(snapshot(plan));
      return { ok: true };
    },
    sendMessage: async (message: Message) => {
      replies.push(message);
      return options.failReply
        ? { ok: false, error: 'invalid_blocks' }
        : { ts: 'r1', ok: true, error: '' };
    },
  } as unknown as Channel;

  return { channel, starts, updates, replies };
}

test('a run keeps one plan message and upserts one task per step', async () => {
  const { channel, starts, updates, replies } = fakeChannel();
  const run = new PlanRun('plan-1', 'marvin · digest', [{ channel, group: 'C1' }]);

  await run.handle({ step: 1, status: 'in_progress', title: 'Step 1' });
  // repeated events for the same step must update it, not append a new task
  await run.handle({ step: 1, status: 'complete', title: 'Step 1 · get_date' });
  await run.handle({ step: 2, status: 'in_progress', title: 'Step 2' });

  expect(await run.finish('  the final answer  ')).toBe(true);

  expect(starts.length).toBe(1);
  expect(starts[0]!.id).toBe('plan-1');
  expect(starts[0]!.title).toBe('marvin · digest');

  const final = updates.at(-1)!;
  const ids = final.tasks.map(task => task.id);
  expect(ids).toEqual(['step-1', 'step-2']);
  expect(new Set(ids).size).toBe(ids.length);
  expect(final.tasks[0]!.title).toBe('Step 1 · get_date');
  expect(final.tasks[0]!.status).toBe('complete');
  // the answer is a thread reply under the plan message, not a card task
  expect(replies.length).toBe(1);
  expect(replies[0]!.content).toBe('the final answer');
  expect(replies[0]!.group).toBe('C1');
  expect(replies[0]!.thread).toBe('m1');
});

test('a removed step disappears from the plan', async () => {
  const { channel, updates, replies } = fakeChannel();
  const run = new PlanRun('plan-remove', 'marvin · digest', [{ channel, group: 'C1' }]);

  await run.handle({ step: 1, status: 'in_progress', title: 'Step 1' });
  await run.handle({ step: 2, status: 'in_progress', title: 'Thinking…' });
  // end_chat removes its own step instead of leaving an empty one
  await run.handle({ step: 2, status: 'complete', title: '', remove: true });

  expect(await run.finish('done')).toBe(true);

  const tasks = updates.at(-1)!.tasks;
  expect(tasks.map(task => task.id)).toEqual(['step-1']);
  expect(replies[0]!.content).toBe('done');
});

test('a run with only control steps keeps one completed row for the reply', async () => {
  const { channel, starts, updates, replies } = fakeChannel();
  const run = new PlanRun('plan-remove-all', 'marvin · digest', [{ channel, group: 'C1' }]);

  await run.handle({ step: 1, status: 'in_progress', title: 'Thinking…' });
  await run.handle({ step: 1, status: 'complete', title: '', remove: true });

  // the plan message must exist for the answer to be posted as its thread reply
  expect(await run.finish('the answer')).toBe(true);
  expect(starts.length).toBe(1);
  const task = updates.at(-1)!.tasks.at(-1)!;
  expect(task.title).toBe('Done');
  expect(task.status).toBe('complete');
  expect(task.details).toBeUndefined();
  expect(replies[0]!.content).toBe('the answer');
});

test('the final answer is sent as a reply without the plan output cap', async () => {
  const { channel, updates, replies } = fakeChannel();
  const run = new PlanRun('plan-2', 'marvin · digest', [{ channel, group: 'C1' }]);

  await run.handle({ step: 1, status: 'in_progress', title: 'Step 1' });
  const answer = 'x'.repeat(constants.SLACK_PLAN_OUTPUT_MAX_CHARS + 500);

  expect(await run.finish(answer)).toBe(true);

  // the card only holds steps; the reply carries the full answer
  const last = updates.at(-1)!.tasks.at(-1)!;
  expect(last.id).toBe('step-1');
  expect(replies[0]!.content.length).toBe(answer.length);
});

test('a failing run marks the active step as error and keeps the plan', async () => {
  const { channel, starts, updates, replies } = fakeChannel();
  const run = new PlanRun('plan-3', 'marvin · digest', [{ channel, group: 'C1' }]);

  await run.handle({ step: 1, status: 'in_progress', title: 'Step 1' });

  expect(await run.finish(undefined, 'model failed')).toBe(true);

  expect(starts.length).toBe(1);
  const task = updates.at(-1)!.tasks.at(-1)!;
  expect(task.id).toBe('step-1');
  expect(task.status).toBe('error');
  expect(task.output).toBe('model failed');
  expect(replies.length).toBe(0);
});

test('the plan is capped at the slack task limit, keeping the newest steps', async () => {
  const { channel, updates } = fakeChannel();
  const run = new PlanRun('plan-4', 'marvin · digest', [{ channel, group: 'C1' }]);

  for (let step = 1; step <= constants.SLACK_PLAN_MAX_TASKS + 5; step++) {
    await run.handle({ step, status: 'in_progress', title: `Step ${step}` });
  }
  expect(await run.finish('done')).toBe(true);

  const tasks = updates.at(-1)!.tasks;
  const total = constants.SLACK_PLAN_MAX_TASKS + 5;
  expect(tasks.length).toBe(constants.SLACK_PLAN_MAX_TASKS);
  expect(tasks[0]!.id).toBe(`step-${total - constants.SLACK_PLAN_MAX_TASKS + 1}`);
  expect(tasks.at(-1)!.id).toBe(`step-${total}`);
});

test('finish returns false when the plan could not be posted', async () => {
  const { channel, starts, updates, replies } = fakeChannel({ failStart: true });
  const run = new PlanRun('plan-5', 'marvin · digest', [{ channel, group: 'C1' }]);

  await run.handle({ step: 1, status: 'in_progress', title: 'Step 1' });

  expect(await run.finish('answer')).toBe(false);
  // one attempt, then the target is marked failed instead of retrying forever
  expect(starts.length).toBe(1);
  expect(updates.length).toBe(0);
  expect(replies.length).toBe(0);
});

test('a partial fan-out replies only under the posted plan', async () => {
  const good = fakeChannel();
  const bad = fakeChannel({ failStart: true });
  const run = new PlanRun('plan-6', 'marvin · digest', [
    { channel: good.channel, group: 'C1' },
    { channel: bad.channel, group: 'C2' },
  ]);

  await run.handle({ step: 1, status: 'in_progress', title: 'Step 1' });

  // one channel posted the plan: success must not duplicate it via sendMessage
  expect(await run.finish('answer')).toBe(true);
  expect(good.starts.length).toBe(1);
  expect(good.updates.at(-1)!.tasks.at(-1)!.id).toBe('step-1');
  expect(bad.updates.length).toBe(0);
  expect(good.replies.length).toBe(1);
  expect(bad.replies.length).toBe(0);
});

test('a failed reply keeps the posted plan and still counts as published', async () => {
  const { channel, updates, replies } = fakeChannel({ failReply: true });
  const run = new PlanRun('plan-7', 'marvin · digest', [{ channel, group: 'C1' }]);

  await run.handle({ step: 1, status: 'in_progress', title: 'Step 1' });

  expect(await run.finish('answer')).toBe(true);
  expect(replies.length).toBe(1);
  expect(updates.at(-1)!.tasks.at(-1)!.status).toBe('complete');
});
