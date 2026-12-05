import { test, expect } from 'bun:test';
import { PlanRun } from './plan.js';
import { Channel, Plan, PlanRef } from './types.js';
import * as constants from './constants.js';

function snapshot(plan: Plan): Plan {
  return JSON.parse(JSON.stringify(plan));
}

function fakeChannel(options: { failStart?: boolean } = {}) {
  const starts: Plan[] = [];
  const updates: Plan[] = [];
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
  } as unknown as Channel;

  return { channel, starts, updates };
}

test('a run keeps one plan message and upserts one task per step', async () => {
  const { channel, starts, updates } = fakeChannel();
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
  expect(ids).toEqual(['step-1', 'step-2', 'result']);
  expect(new Set(ids).size).toBe(ids.length);
  expect(final.tasks[0]!.title).toBe('Step 1 · get_date');
  expect(final.tasks[0]!.status).toBe('complete');
  expect(final.tasks.at(-1)!.output).toBe('the final answer');
});

test('the result task is trimmed to the output cap', async () => {
  const { channel, updates } = fakeChannel();
  const run = new PlanRun('plan-2', 'marvin · digest', [{ channel, group: 'C1' }]);

  await run.handle({ step: 1, status: 'in_progress', title: 'Step 1' });
  const answer = 'x'.repeat(constants.SLACK_PLAN_OUTPUT_MAX_CHARS + 500);

  expect(await run.finish(answer)).toBe(true);

  const result = updates.at(-1)!.tasks.at(-1)!;
  expect(result.id).toBe('result');
  expect(result.output!.endsWith('...')).toBe(true);
  expect(result.output!.length).toBe(constants.SLACK_PLAN_OUTPUT_MAX_CHARS + 3);
});

test('a failing run marks the active step as error and keeps the plan', async () => {
  const { channel, starts, updates } = fakeChannel();
  const run = new PlanRun('plan-3', 'marvin · digest', [{ channel, group: 'C1' }]);

  await run.handle({ step: 1, status: 'in_progress', title: 'Step 1' });

  expect(await run.finish(undefined, 'model failed')).toBe(true);

  expect(starts.length).toBe(1);
  const task = updates.at(-1)!.tasks.at(-1)!;
  expect(task.id).toBe('step-1');
  expect(task.status).toBe('error');
  expect(task.output).toBe('model failed');
});

test('the plan is capped at the slack task limit, keeping the result', async () => {
  const { channel, updates } = fakeChannel();
  const run = new PlanRun('plan-4', 'marvin · digest', [{ channel, group: 'C1' }]);

  for (let step = 1; step <= constants.SLACK_PLAN_MAX_TASKS + 5; step++) {
    await run.handle({ step, status: 'in_progress', title: `Step ${step}` });
  }
  expect(await run.finish('done')).toBe(true);

  const tasks = updates.at(-1)!.tasks;
  const total = constants.SLACK_PLAN_MAX_TASKS + 5;
  const kept = constants.SLACK_PLAN_MAX_TASKS - 1;
  expect(tasks.length).toBe(constants.SLACK_PLAN_MAX_TASKS);
  expect(tasks[0]!.id).toBe(`step-${total - kept + 1}`);
  expect(tasks.at(-1)!.id).toBe('result');
});

test('finish returns false when the plan could not be posted', async () => {
  const { channel, starts, updates } = fakeChannel({ failStart: true });
  const run = new PlanRun('plan-5', 'marvin · digest', [{ channel, group: 'C1' }]);

  await run.handle({ step: 1, status: 'in_progress', title: 'Step 1' });

  expect(await run.finish('answer')).toBe(false);
  // one attempt, then the target is marked failed instead of retrying forever
  expect(starts.length).toBe(1);
  expect(updates.length).toBe(0);
});

test('a partial fan-out keeps the posted plan instead of falling back', async () => {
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
  expect(good.updates.at(-1)!.tasks.at(-1)!.output).toBe('answer');
  expect(bad.updates.length).toBe(0);
});
