import { test, expect } from 'bun:test';
import Engine from '../engine.js';
import WebFetchTool from './web_fetch.js';

function makeTool(): WebFetchTool {
  return new WebFetchTool(new Engine());
}

// swap global fetch for the duration of one test, always restoring it
async function withFetch<T>(stub: typeof fetch, fn: () => Promise<T>): Promise<T> {
  const original = globalThis.fetch;
  globalThis.fetch = stub;
  try {
    return await fn();
  } finally {
    globalThis.fetch = original;
  }
}

test('web_fetch rejects non-http(s) URLs', async () => {
  let called = false;
  await withFetch((async () => { called = true; return new Response(''); }) as typeof fetch, async () => {
    await expect(makeTool().call({ url: 'file:///etc/passwd' })).rejects.toThrow(/only http\/https/);
  });
  expect(called).toBe(false);
});

test('web_fetch rejects loopback and private addresses', async () => {
  let called = false;
  await withFetch((async () => { called = true; return new Response(''); }) as typeof fetch, async () => {
    for (const url of ['http://127.0.0.1:7331/status', 'http://localhost:7331/', 'http://192.168.1.10/', 'http://[::1]/']) {
      await expect(makeTool().call({ url })).rejects.toThrow(/private address/);
    }
  });
  expect(called).toBe(false);
});

test('web_fetch validates redirect targets', async () => {
  await withFetch((async () => new Response('', {
    status: 302,
    headers: { location: 'http://169.254.169.254/latest/meta-data/' },
  })) as unknown as typeof fetch, async () => {
    await expect(makeTool().call({ url: 'http://93.184.216.34/' })).rejects.toThrow(/private address/);
  });
});

test('web_fetch gives up after too many redirects', async () => {
  await withFetch((async () => new Response('', {
    status: 302,
    headers: { location: 'http://93.184.216.34/again' },
  })) as unknown as typeof fetch, async () => {
    await expect(makeTool().call({ url: 'http://93.184.216.34/' })).rejects.toThrow(/too many redirects/);
  });
});

test('web_fetch fetches a public page and converts it to markdown', async () => {
  let seen = '';
  const result = await withFetch((async (url: URL | RequestInfo) => {
    seen = String(url);
    return new Response('<html><body><h1>Hello</h1><p>world</p></body></html>', {
      status: 200,
      headers: { 'content-type': 'text/html' },
    });
  }) as unknown as typeof fetch, async () => makeTool().call({ url: 'http://93.184.216.34/page' }));

  expect(seen).toBe('http://93.184.216.34/page');
  expect(result.result).toContain('# Hello');
  expect(result.result).toContain('world');
});
