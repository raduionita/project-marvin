import { test, expect } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import Engine from '../engine.js';
import WebBrowseTool from './web_browse.js';

type PageConfig = { body?: string; title?: string; gotoError?: Error };

class FakePage {
  public closed = false;
  public config: PageConfig;

  constructor(config: PageConfig = {}) {
    this.config = config;
  }

  public setDefaultNavigationTimeout(_ms: number) {}

  public async goto(_url: string, _options?: unknown) {
    if (this.config.gotoError) throw this.config.gotoError;
  }

  public async evaluate(_fn: unknown, ..._args: unknown[]) {
    return this.config.body ?? '';
  }

  public async title() {
    return this.config.title ?? '';
  }

  public async close() {
    this.closed = true;
  }

  public isClosed() {
    return this.closed;
  }
}

function fakeEngine(page: FakePage | undefined): Engine {
  const engine = new Engine();
  engine.work = mkdtempSync(join(tmpdir(), 'marvin-webbrowse-'));
  if (page) {
    engine.systems['browser'] = { newPage: async () => page } as any;
  }
  return engine;
}

test('web_browse returns an error when no browser is loaded', async () => {
  const engine = fakeEngine(undefined);
  const result = await new WebBrowseTool(engine).call({ url: 'https://example.com' });

  expect(result.error).toContain('Browser is not loaded');
  expect(result.body).toBe('');
  rmSync(engine.work, { recursive: true, force: true });
});

test('web_browse converts the page body to markdown and reports the title', async () => {
  const page = new FakePage({
    title: 'My Page',
    body: '<h1>Hello</h1><p>World</p><script>ignore()</script>',
  });
  const engine = fakeEngine(page);

  const result = await new WebBrowseTool(engine).call({ url: 'https://example.com' });

  expect(result.title).toBe('My Page');
  expect(result.body).toContain('Hello');
  expect(result.body).toContain('World');
  // turndown removes scripts
  expect(result.body).not.toContain('ignore');
  expect(result.error).toBe('');
  expect(page.isClosed()).toBe(true);
  rmSync(engine.work, { recursive: true, force: true });
});

test('web_browse reports a generic error and closes the page on navigation failure', async () => {
  const page = new FakePage({ gotoError: new Error('navigation timeout') });
  const engine = fakeEngine(page);

  const result = await new WebBrowseTool(engine).call({ url: 'https://example.com' });

  expect(result.title).toBe('error');
  expect(result.error).toBe('web_browse: error');
  expect(page.isClosed()).toBe(true);
  rmSync(engine.work, { recursive: true, force: true });
});
