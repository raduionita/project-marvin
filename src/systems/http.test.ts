import { test, expect } from 'bun:test';
import { createServer, type AddressInfo } from 'net';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import Engine from '../engine.js';
import { Config } from '../types.js';
import HttpSystem from './http.js';

// grab a free loopback port, then release it for the http system
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port;
      server.close(() => resolve(port));
    });
  });
}

function buildEngine(overrides: { apiToken?: string; state?: Engine['state'] } = {}): Engine {
  const engine = new Engine();
  engine.work = mkdtempSync(join(tmpdir(), 'marvin-http-'));
  engine.state = overrides.state ?? 'exec';
  engine.config = {
    settings: {
      name: 'marvin',
      host: '127.0.0.1',
      port: 7331,
      logLevel: 'error',
      apiToken: overrides.apiToken ?? 'secret',
    },
    channels: {},
    models: {},
    agents: {},
    tasks: {},
    mcps: {},
  } as Config;
  return engine;
}

async function withServer<T>(
  engine: Engine,
  fn: (port: number, base: string) => Promise<T>,
): Promise<T> {
  const system = new HttpSystem(engine);
  await system.load();
  const port = (engine.config.settings.port as number);
  try {
    return await fn(port, `http://127.0.0.1:${port}`);
  } finally {
    await system.drop();
    rmSync(engine.work, { recursive: true, force: true });
  }
}

test('http _health is public', async () => {
  const engine = buildEngine();
  engine.config.settings.port = await freePort();

  await withServer(engine, async (_port, base) => {
    const res = await fetch(`${base}/_health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, data: {} });
  });
});

test('http rejects requests when the token is the default changeme', async () => {
  const engine = buildEngine({ apiToken: 'changeme' });
  engine.config.settings.port = await freePort();

  await withServer(engine, async (_port, base) => {
    const res = await fetch(`${base}/status`, {
      headers: { Authorization: 'Bearer changeme' },
    });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ ok: false, error: 'Unauthorized' });
  });
});

test('http rejects requests without a valid token', async () => {
  const engine = buildEngine();
  engine.config.settings.port = await freePort();

  await withServer(engine, async (_port, base) => {
    const missing = await fetch(`${base}/status`);
    expect(missing.status).toBe(401);

    const wrong = await fetch(`${base}/status`, {
      headers: { Authorization: 'Bearer nope' },
    });
    expect(wrong.status).toBe(401);
  });
});

test('http accepts the bearer token and the query token', async () => {
  const engine = buildEngine({ state: 'exec' });
  engine.config.settings.port = await freePort();

  await withServer(engine, async (_port, base) => {
    const header = await fetch(`${base}/status`, {
      headers: { Authorization: 'Bearer secret' },
    });
    expect(header.status).toBe(200);
    const headerBody = await header.json() as any;
    expect(headerBody.ok).toBe(true);
    expect(headerBody.data.state).toBe('exec');
    expect(headerBody.data.paused).toBe(false);

    const query = await fetch(`${base}/status?token=secret`);
    expect(query.status).toBe(200);
    const queryBody = await query.json() as any;
    expect(queryBody.data.state).toBe('exec');
  });
});

test('http reload calls execReload', async () => {
  const engine = buildEngine();
  engine.config.settings.port = await freePort();

  let reloads = 0;
  engine.execReload = async () => { reloads++; };

  await withServer(engine, async (_port, base) => {
    const res = await fetch(`${base}/reload`, {
      headers: { Authorization: 'Bearer secret' },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, data: {} });
    expect(reloads).toBe(1);
  });
});

test('http chat requires a message', async () => {
  const engine = buildEngine();
  engine.config.settings.port = await freePort();

  await withServer(engine, async (_port, base) => {
    const res = await fetch(`${base}/chat`, {
      method: 'POST',
      headers: { Authorization: 'Bearer secret', 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ ok: false, error: 'Missing "message" in body' });
  });
});

test('http chat returns 404 for an unknown agent', async () => {
  const engine = buildEngine();
  engine.config.settings.port = await freePort();

  await withServer(engine, async (_port, base) => {
    const res = await fetch(`${base}/chat`, {
      method: 'POST',
      headers: { Authorization: 'Bearer secret', 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'hi', agentId: 'ghost' }),
    });
    expect(res.status).toBe(404);
  });
});

test('http chat runs the agent and returns its result', async () => {
  const engine = buildEngine();
  engine.config.settings.port = await freePort();

  const calls: Array<{ chatId: string | undefined; message: string }> = [];
  engine.agents['marvin'] = {
    sendChat: async (chatId: string | undefined, message: string) => {
      calls.push({ chatId, message });
      return { content: 'hello back', steps: 2, usage: 10 };
    },
  } as any;

  await withServer(engine, async (_port, base) => {
    const res = await fetch(`${base}/chat`, {
      method: 'POST',
      headers: { Authorization: 'Bearer secret', 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'hi there' }),
    });

    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.ok).toBe(true);
    expect(body.data.content).toBe('hello back');
    expect(body.data.steps).toBe(2);
    expect(body.data.agentId).toBe('marvin');
    expect(String(body.data.chatId).startsWith('http-')).toBe(true);
    expect(calls).toEqual([{ chatId: body.data.chatId, message: 'hi there' }]);
  });
});

test('http chat reports an agent error as 500', async () => {
  const engine = buildEngine();
  engine.config.settings.port = await freePort();

  engine.agents['marvin'] = {
    sendChat: async () => ({ content: '', steps: 0, error: 'model exploded' }),
  } as any;

  await withServer(engine, async (_port, base) => {
    const res = await fetch(`${base}/chat`, {
      method: 'POST',
      headers: { Authorization: 'Bearer secret', 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'hi' }),
    });
    expect(res.status).toBe(500);
    const body = await res.json() as any;
    expect(body.ok).toBe(false);
    expect(body.error).toContain('model exploded');
  });
});

test('http returns 400 for an unknown command', async () => {
  const engine = buildEngine();
  engine.config.settings.port = await freePort();

  await withServer(engine, async (_port, base) => {
    const res = await fetch(`${base}/nope`, {
      headers: { Authorization: 'Bearer secret' },
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ ok: false, error: 'Unknown command' });
  });
});

test('http pause/resume toggles engine scheduling', async () => {
  const engine = buildEngine();
  engine.config.settings.port = await freePort();

  await withServer(engine, async (_port, base) => {
    const pause = await fetch(`${base}/pause`, {
      method: 'POST',
      headers: { Authorization: 'Bearer secret' },
    });
    expect(pause.status).toBe(200);
    expect(engine.paused).toBe(true);
    const pausedBody = await pause.json() as any;
    expect(pausedBody.data.paused).toBe(true);

    const twice = await fetch(`${base}/pause`, {
      method: 'POST',
      headers: { Authorization: 'Bearer secret' },
    });
    expect(twice.status).toBe(409);

    const resume = await fetch(`${base}/resume`, {
      method: 'POST',
      headers: { Authorization: 'Bearer secret' },
    });
    expect(resume.status).toBe(200);
    expect(engine.paused).toBe(false);
    const resumedBody = await resume.json() as any;
    expect(resumedBody.data.paused).toBe(false);

    const twiceResume = await fetch(`${base}/resume`, {
      method: 'POST',
      headers: { Authorization: 'Bearer secret' },
    });
    expect(twiceResume.status).toBe(409);
  });
});

test('http pause rejects requests without a token', async () => {
  const engine = buildEngine();
  engine.config.settings.port = await freePort();

  await withServer(engine, async (_port, base) => {
    const res = await fetch(`${base}/pause`, { method: 'POST' });
    expect(res.status).toBe(401);
    expect(engine.paused).toBe(false);
  });
});

test('http load settles when the port is already taken', async () => {
  const engine = buildEngine();
  const port = await freePort();
  engine.config.settings.port = port;

  // occupy the port so the system cannot bind
  const blocker = createServer();
  await new Promise<void>((resolve) => blocker.listen(port, '127.0.0.1', resolve));

  const system = new HttpSystem(engine);
  try {
    // a hanging bind would leave this promise pending forever
    await system.load();
    expect(system.ping()).toBe(false);
    await system.drop();
  } finally {
    await new Promise<void>((resolve) => blocker.close(() => resolve()));
    rmSync(engine.work, { recursive: true, force: true });
  }
});

test('http ping reports the listening server', async () => {
  const engine = buildEngine();
  engine.config.settings.port = await freePort();

  const system = new HttpSystem(engine);
  await system.load();
  try {
    expect(system.ping()).toBe(true);
  } finally {
    await system.drop();
    rmSync(engine.work, { recursive: true, force: true });
  }

  expect(system.ping()).toBe(false);
});
