import { test, expect } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import Engine from '../engine.js';
import WebSearchTool from './web_search.js';

type PageConfig = {
  // raw d.js body (web search response)
  text?: string;
  // rendered DOM link list (web search fallback)
  links?: { title: string; link: string }[];
  // per-search token and the JSON returned by i.js / news.js
  vqd?: string;
};

class FakePage {
  public closed = false;
  public config: PageConfig;

  constructor(config: PageConfig = {}) {
    this.config = config;
  }

  public setDefaultNavigationTimeout(_ms: number) {}

  public async goto(_url: string, _options?: unknown) {}

  public async evaluate(_fn: unknown, ...args: unknown[]) {
    if (this.config.links !== undefined) return this.config.links;
    // page.evaluate(() => window.vqd)
    if (args.length === 0) return this.config.vqd ?? '';
    // page.evaluate((url, timeout) => fetch(...))
    return this.config.text ?? '';
  }

  public async waitForResponse(_predicate: unknown, _options?: unknown) {
    if (this.config.text === undefined) throw new Error('no d.js response');
    const text = this.config.text;
    return { text: async () => text };
  }

  public async waitForFunction(_fn: unknown, _options?: unknown) {
    if (!this.config.vqd) throw new Error('vqd not rendered');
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
  engine.work = mkdtempSync(join(tmpdir(), 'marvin-websearch-'));
  if (page) {
    engine.systems['browser'] = { newPage: async () => page } as any;
  }
  return engine;
}

// build a d.js body the way DuckDuckGo inlines it
function ddgScript(results: unknown[]): string {
  return `\nwindow.execDeep = function(){};\nDDG.pageLayout.load('d',${JSON.stringify(results)});DDG.duckbar.loadModule('x');\n`;
}

test('web_search throws when no browser is loaded', async () => {
  const engine = fakeEngine(undefined);

  await expect(new WebSearchTool(engine).call({ query: 'news' })).rejects.toThrow('Browser is not loaded');
  rmSync(engine.work, { recursive: true, force: true });
});

test('web_search parses the d.js payload into results', async () => {
  const page = new FakePage({
    text: ddgScript([
      { t: '<b>First</b>', a: '<p>Body one</p>', c: 'https://a.example' },
      { t: 'Second', a: 'Body two', c: 'https://b.example' },
    ]),
  });
  const engine = fakeEngine(page);

  const result = await new WebSearchTool(engine).call({ query: 'germany' });
  const results = result.results as any[];

  expect(result.description).toBe('2 results');
  expect(results.length).toBe(2);
  expect(results[0].title).toContain('First');
  expect(results[0].link).toBe('https://a.example');
  expect(results[1].link).toBe('https://b.example');
  expect(page.isClosed()).toBe(true);
  rmSync(engine.work, { recursive: true, force: true });
});

test('web_search falls back to the rendered DOM when d.js is unavailable', async () => {
  const page = new FakePage({
    links: [
      { title: 'Dom result', link: 'https://dom.example' },
    ],
  });
  const engine = fakeEngine(page);

  const result = await new WebSearchTool(engine).call({ query: 'germany' });
  const results = result.results as any[];

  expect(result.description).toBe('1 results');
  expect(results.length).toBe(1);
  expect(results[0].title).toBe('Dom result');
  expect(results[0].link).toBe('https://dom.example');
  expect(page.isClosed()).toBe(true);
  rmSync(engine.work, { recursive: true, force: true });
});

test('web_search reports an error when d.js and the DOM fallback both fail', async () => {
  const page = new FakePage({ links: [] });
  const engine = fakeEngine(page);

  const result = await new WebSearchTool(engine).call({ query: 'germany' });

  expect(result.results).toEqual([]);
  expect(result.error).toContain('web_search failed');
  expect(page.isClosed()).toBe(true);
  rmSync(engine.work, { recursive: true, force: true });
});

test('web_search images uses the vqd token and i.js endpoint', async () => {
  const page = new FakePage({
    vqd: 'vqd-token',
    text: JSON.stringify({ results: [{ image: 'https://img.example/1.png', title: 'Image one' }] }),
  });
  const engine = fakeEngine(page);

  const result = await new WebSearchTool(engine).call({ query: 'cats', type: 'images' });

  expect(result.description).toBe('1 results');
  expect(result.results).toEqual([{ title: 'Image one', image: 'https://img.example/1.png' }]);
  expect(page.isClosed()).toBe(true);
  rmSync(engine.work, { recursive: true, force: true });
});

test('web_search news parses the news.js payload', async () => {
  const page = new FakePage({
    vqd: 'vqd-token',
    text: JSON.stringify({
      results: [{
        title: 'Breaking <b>news</b>',
        url: 'https://news.example/story',
        excerpt: '<p>Something happened</p>',
        image: 'https://news.example/img.png',
      }],
    }),
  });
  const engine = fakeEngine(page);

  const result = await new WebSearchTool(engine).call({ query: 'world', type: 'news' });
  const results = result.results as any[];

  expect(result.description).toBe('1 results');
  expect(results.length).toBe(1);
  expect(results[0].title).toContain('Breaking');
  expect(results[0].url).toBe('https://news.example/story');
  expect(results[0].excerpt).toContain('Something happened');
  expect(page.isClosed()).toBe(true);
  rmSync(engine.work, { recursive: true, force: true });
});
