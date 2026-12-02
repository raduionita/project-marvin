import { test, expect } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import Engine from './engine.js';
import OpenaiModel from './models/openai.js';
import { Agent } from './agent.js';
import RememberTool from './tools/remember.js';
import { Config, Message, Tool, ToolMeta } from './types.js';

// These tests guard prompt-cache efficiency end to end: they drive the real
// OpenAI provider and inspect the request bodies it would put on the wire.
// OpenAI caches on an exact prefix (tools first, then messages), so any
// reordering or per-step rewrite of the early prompt defeats the cache.

// --- harness ---

const origFetch = globalThis.fetch;

/** Requests captured from the mocked fetch, in order. */
let bodies: Array<{ [key: string]: any }> = [];

/** Reply shapes the mocked API returns, consumed in order. */
let script: Array<() => { [key: string]: any }> = [];

function installFetch(replies: Array<() => { [key: string]: any }>) {
  bodies = [];
  script = replies;
  let call = 0;

  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)) as { [key: string]: any });
    const next = script[Math.min(call++, script.length - 1)]!;
    return new Response(JSON.stringify(next()), { status: 200 });
  }) as typeof fetch;
}

function restoreFetch() {
  globalThis.fetch = origFetch;
}

/** A tool-call step: the model asks to run `echo`. */
function toolStep(id: string) {
  return () => ({
    id: `resp-${id}`,
    choices: [{
      finish_reason: 'tool_calls',
      index: 0,
      message: {
        role: 'assistant',
        content: '',
        tool_calls: [{
          id,
          type: 'function',
          function: { name: 'echo', arguments: '{"text":"hi"}' },
        }],
      },
    }],
    usage: { prompt_tokens: 10, completion_tokens: 1 },
  });
}

/** A final text step: the model ends the turn. */
function stopStep(content: string) {
  return () => ({
    id: `resp-${content}`,
    choices: [{ finish_reason: 'stop', index: 0, message: { role: 'assistant', content } }],
    usage: { prompt_tokens: 10, completion_tokens: 1 },
  });
}

/** A forced memorize step: the model calls `remember`. */
function rememberStep(content: string) {
  return () => ({
    id: 'resp-remember',
    choices: [{
      finish_reason: 'tool_calls',
      index: 0,
      message: {
        role: 'assistant',
        content: '',
        tool_calls: [{
          id: 'm1',
          type: 'function',
          function: { name: 'remember', arguments: JSON.stringify({ content }) },
        }],
      },
    }],
    usage: { prompt_tokens: 10, completion_tokens: 1 },
  });
}

class EchoTool extends Tool {
  public meta: ToolMeta = {
    type: 'function',
    group: 'general',
    function: {
      name: 'echo',
      description: 'echo the input',
      parameters: { type: 'object', properties: { text: { type: 'string', description: 'text to echo' } } },
    },
  };

  async call(): Promise<{ [key: string]: any }> {
    return { ok: true };
  }
}

function buildHarness(replies: Array<() => { [key: string]: any }>, memory = false): {
  engine: Engine;
  agent: Agent;
} {
  const engine = new Engine();
  engine.state = 'exec';
  engine.work = mkdtempSync(join(tmpdir(), 'marvin-cache-'));
  engine.config = {
    timestamp: Date.now(),
    settings: { name: 'marvin', host: '127.0.0.1', port: 7331, logLevel: 'info', apiToken: 'changeme', memory },
    channels: {},
    models: {},
    agents: {},
    tasks: {},
    mcps: {},
  } as Config;

  const model = new OpenaiModel(engine, {
    model: 'gpt-4o',
    baseUrl: 'https://api.test',
    apiKey: 'sk-test',
  });

  const agent = new Agent(engine, {
    id: 'marvin',
    identity: 'You are marvin.',
    channels: {},
    model,
  });
  engine.agents['marvin'] = agent;
  agent.tools['echo'] = new EchoTool(engine);

  if (memory) {
    engine.tools['remember'] = new RememberTool(engine);
    agent.tools['remember'] = engine.tools['remember']!;
  }

  installFetch(replies);
  return { engine, agent };
}

function cleanup(engine: Engine) {
  restoreFetch();
  rmSync(engine.work, { recursive: true, force: true });
}

/** The wire shape OpenAI builds for one stored message (see OpenaiModel.sendChat). */
function wire(messages: Message[]): unknown[] {
  return messages.map((m) => JSON.parse(JSON.stringify({
    role: m.role,
    content: m.content,
    tool_call_id: m.toolId,
    tool_calls: m.tools?.map((t) => ({
      id: t.id,
      type: 'function',
      function: { name: t.name, arguments: JSON.stringify(t.arguments) },
    })),
  })));
}

/** Index of the first message that differs between two requests. */
function divergence(a: unknown[], b: unknown[]): number {
  let i = 0;
  while (i < a.length && i < b.length && JSON.stringify(a[i]) === JSON.stringify(b[i])) i++;
  return i;
}

/** Assert that `next` reuses the first `count` messages of `prev` byte for byte. */
function expectReusedPrefix(prev: unknown[], next: unknown[], count: number) {
  const at = divergence(prev, next);
  if (at !== count) {
    throw new Error([
      `prompt-cache prefix broke at message ${at} (expected ${count})`,
      `prev[${at}]: ${JSON.stringify(prev[at])}`,
      `next[${at}]: ${JSON.stringify(next[at])}`,
    ].join('\n'));
  }
}

// ==================== cache guards ====================

test('cache: tool-loop steps reuse the whole prompt prefix', async () => {
  const { engine, agent } = buildHarness([toolStep('t1'), toolStep('t2'), stopStep('done')]);

  try {
    await agent.sendChat('cache-loop', 'hello');
    expect(bodies.length).toBe(3);

    // the tool list is serialized before messages: it must never change
    for (const body of bodies) expect(body.tools).toEqual(bodies[0]!.tools);

    // only the trailing budget progresses; every earlier message is reused
    for (let i = 1; i < bodies.length; i++) {
      const prev = bodies[i - 1]!.messages;
      const next = bodies[i]!.messages;
      expectReusedPrefix(prev, next, prev.length - 1);
      expect(String(next.at(-1)!.content)).toContain(`- Budget: step ${i + 1} of`);
    }

    // context is injected once, right before the real user message
    expect(bodies[0]!.messages[1].role).toBe('user');
    expect(String(bodies[0]!.messages[1].content)).toContain('[Auto-loaded context, not a user request]');
    expect(bodies[0]!.messages[2]).toEqual({ role: 'user', content: 'hello' });
  } finally {
    cleanup(engine);
  }
});

test('cache: a new turn reuses the persisted transcript as its prefix', async () => {
  const { engine, agent } = buildHarness([stopStep('first'), stopStep('second')]);

  try {
    await agent.sendChat('cache-turn', 'one');
    const persisted = wire(agent.loadChat('cache-turn').messages);

    // the transient context/budget is never persisted
    expect(persisted.map((m: any) => m.content).join('\n')).not.toContain('[Auto-loaded context');

    await agent.sendChat('cache-turn', 'two');
    expect(bodies.length).toBe(2);

    // turn 2 starts with turn 1's saved history verbatim
    expectReusedPrefix(persisted, bodies[1]!.messages, persisted.length);
    expect(bodies[1]!.tools).toEqual(bodies[0]!.tools);
  } finally {
    cleanup(engine);
  }
});

test('cache: the memorize fork reuses the tool list and transcript prefix', async () => {
  const { engine, agent } = buildHarness([stopStep('done'), rememberStep('liked tea')], true);

  try {
    await agent.sendChat('cache-memo', 'hello');
    expect(bodies.length).toBe(2);

    const persisted = wire(agent.loadChat('cache-memo').messages);

    // the fork must not rewrite the tools (that would invalidate the cached prefix)
    expect(bodies[1]!.tools).toEqual(bodies[0]!.tools);
    expect(bodies[1]!.tool_choice).toEqual({ type: 'function', function: { name: 'remember' } });

    // and it starts from the persisted transcript, only appending the summarize prompt
    expectReusedPrefix(persisted, bodies[1]!.messages, persisted.length);
    expect(String(bodies[1]!.messages.at(-1)!.content)).toContain('Summarize anything worth remembering');
  } finally {
    cleanup(engine);
  }
});

test('cache: the tool list is identical on every request of a run and its fork', async () => {
  const { engine, agent } = buildHarness([toolStep('t1'), stopStep('done'), rememberStep('note')], true);

  try {
    await agent.sendChat('cache-tools', 'hello');
    expect(bodies.length).toBe(3); // two loop steps + one memorize fork

    const first = bodies[0]!.tools;
    for (const body of bodies) expect(body.tools).toEqual(first);

    // messages are only ever appended in order: each loop step extends the last one
    expect(divergence(bodies[0]!.messages, bodies[1]!.messages)).toBe(bodies[0]!.messages.length - 1);

    // the fork starts from the saved transcript, even after a tool loop
    const persisted = wire(agent.loadChat('cache-tools').messages);
    expectReusedPrefix(persisted, bodies[2]!.messages, persisted.length);
  } finally {
    cleanup(engine);
  }
});
