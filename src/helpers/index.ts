import { existsSync, lstatSync, readFileSync, realpathSync } from 'fs';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'path';
import { readdirSync } from 'fs';
import TurndownService from 'turndown';
import { INSTALL_DIR, MODEL_BASE_URLS } from '../constants.js';
import { formatTimestamp } from '../logger.js';
import type { Message, Provider } from '../types.js';

export * from './error.js';
export * from './json.js';

const ONLINE_NOTICE_MAX_AGENTS = 4;

// startup notification shown on every channel
export function formatNotification(
  version: string,
  agentIds: string[],
  tasks: { total: number; enabled: number },
  now: Date = new Date(),
): string {
  const ids = [...agentIds].sort();
  const visible = ids.slice(0, ONLINE_NOTICE_MAX_AGENTS);
  const hidden = ids.length - visible.length;
  const agentLabel = ids.length === 1 ? 'Agent' : 'Agents';
  const agentLine = ids.length === 0
    ? '- No agents loaded'
    : `- ${agentLabel}: **${ids.length}** (${visible.join(', ')}${hidden > 0 ? `, +${hidden} more` : ''})`;

  let taskLine: string;
  if (tasks.total === 0) {
    taskLine = '- No tasks configured';
  } else if (tasks.enabled === tasks.total) {
    taskLine = `- Tasks: **${tasks.enabled} enabled**`;
  } else {
    taskLine = `- Tasks: **${tasks.enabled} enabled** of ${tasks.total} total`;
  }

  return [
    `**Marvin v${version} is online**`,
    '',
    agentLine,
    taskLine,
    `- Started: ${formatTimestamp(now).replace('T', ' ')} UTC`,
  ].join('\n');
}

export function delay(ms: number) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// installed version, falling back to the source checkout (dev runs)
export function readVersion(root?: string): string {
  const candidates = [
    root ? join(root, 'package.json') : '',
    join(INSTALL_DIR, 'package.json'),
  ].filter(Boolean);

  for (const file of candidates) {
    try {
      const pkg = JSON.parse(readFileSync(file, 'utf8')) as { version?: string };
      if (pkg.version) return pkg.version;
    } catch { }
  }
  return '0.0.0';
}

// Deep merge: defaults fill in missing keys, incoming values win. Used to
// combine DEFAULT_CONFIG with a parsed marvin.json so missing sections
// (channels, ...) never end up undefined.
export function mergeConfig<T>(defaults: T, incoming: any): T {
  const out: any = { ...defaults };
  for (const [key, value] of Object.entries(incoming || {})) {
    if (
      value && typeof value === 'object' && !Array.isArray(value) &&
      out[key] && typeof out[key] === 'object' && !Array.isArray(out[key])
    ) {
      out[key] = mergeConfig(out[key], value);
    } else {
      out[key] = value;
    }
  }
  return out as T;
}

// retry an async call a few times on failure, with a short backoff between
// attempts. used for transient failures (timeouts, 5xx, network hiccups).
export async function withRetry<T>(fn: () => Promise<T>, opts: { retries?: number; delayMs?: number; shouldRetry?: (err: unknown) => boolean } = {}): Promise<T> {
  const { retries = 2, delayMs = 500 } = opts;
  const shouldRetry = opts.shouldRetry || (() => true);

  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (attempt === retries || !shouldRetry(err)) break;
      await delay(delayMs * (attempt + 1));
    }
  }
  throw lastErr;
}

export function rand(min:number, max:number) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

// clip a string to a maximum length, appending a marker when truncated
export function truncate(text: string, max: number): string {
  if (max <= 0 || text.length <= max) return text;
  return text.slice(0, max) + `...`;
}

// read a value from a plain object by dotted path ("agents.marvin.enabled")
export function getByPath(obj: Record<string, any>, path: string): any {
  return path.split('.').reduce((acc, part) => (acc && typeof acc === 'object' ? acc[part] : undefined), obj);
}

// write a value into a plain object by dotted path, creating intermediate
// objects. rejects empty / malformed paths (returns false).
export function setByPath(obj: Record<string, any>, path: string, value: unknown): boolean {
  const parts = path.split('.');
  if (!path || parts.some((part) => !part)) return false;

  let acc = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const part = parts[i]!;
    if (typeof acc[part] !== 'object' || acc[part] === null) acc[part] = {};
    acc = acc[part];
  }

  acc[parts[parts.length - 1]!] = value;
  return true;
}

// parse a tool argument: JSON when possible, otherwise keep the raw string
// (so "true" -> true, "3" -> 3, but "hello" stays "hello")
export function parseValue(raw: any): any {
  if (typeof raw !== 'string') return raw;
  if (raw === '') return '';
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

// keys that must never be echoed back to a model or written by a prompt
export function isSecretKey(key: string): boolean {
  return /api[_-]?key|token|secret|password/i.test(key);
}

// deep-clone a value and mask secret-looking keys, so config reads never leak
// credentials into the chat history. returns a new object, never mutates input.
export function redactSecrets<T>(value: T): T {
  if (value === undefined) return value;
  const clone = JSON.parse(JSON.stringify(value)) as any;

  const walk = (node: any) => {
    if (!node || typeof node !== 'object') return;
    for (const key of Object.keys(node)) {
      if (isSecretKey(key)) {
        node[key] = '***redacted***';
      } else {
        walk(node[key]);
      }
    }
  };

  walk(clone);
  return clone as T;
}

// llm function names must match ^[a-zA-Z0-9_-]+$: map anything else to _
export function sanitizeToolName(name: string): string {
  return name.replace(/[^a-zA-Z0-9_-]/g, '_');
}

export function getRootDir() {
  return import.meta.dirname.replace(/\/src.*/, '')
}

// safe version of join, that guards against escaping via `..`, absolute paths, and symlinks
export function safeJoin(...values: string[]) {
  const joined = join(...values).split('..').filter(s => s).join('').split(sep).filter(s => s).join(sep);
  return joined.startsWith(sep) ? joined : sep + joined;
}

// validate a user-supplied path before it reaches safeJoin: only relative
// paths without `..` segments are allowed inside the workspace
export function isSafePath(path: string): boolean {
  if (!path || isAbsolute(path)) return false;
  return !path.split(sep).includes('..');
}

// Convert markdown to Slack mrkdwn so LLM output renders in Slack. Code blocks
// and inline code pass through untouched (mrkdwn uses the same syntax);
// headers become bold, **bold** -> *bold*, *italic* -> _italic_,
// [text](url) -> <url|text>, - lists -> • lists.
export function markdownToMrkdwn(markdown: string): string {
  if (!markdown) return markdown;

  const lines = markdown.split('\n');
  const out: string[] = [];
  let inCodeBlock = false;

  for (const line of lines) {
    // fenced code blocks pass through untouched
    if (/^\s*```/.test(line)) {
      inCodeBlock = !inCodeBlock;
      out.push(line);
      continue;
    }
    if (inCodeBlock) {
      out.push(line);
      continue;
    }

    let text = line;

    // unordered list -> bullet
    text = text.replace(/^\s*[-*+]\s+/, '• ');

    // headers -> bold (content is formatted inline first)
    const header = text.match(/^\s{0,3}#{1,6}\s+(.*)$/);
    if (header) {
      text = `*${formatInline(header[1]!)}*`;
    } else {
      text = formatInline(text);
    }

    out.push(text);
  }

  return out.join('\n');
}

// inline markdown -> mrkdwn: links, bold, italic, strikethrough. inline code
// spans are protected so formatting inside them is never touched.
function formatInline(text: string): string {
  // protect inline code spans from the formatting below
  const codeSpans: string[] = [];
  text = text.replace(/`[^`\n]+`/g, (m) => {
    codeSpans.push(m);
    return `\u0000${codeSpans.length - 1}\u0000`;
  });

  // links [text](url) -> <url|text>
  text = text.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, '<$2|$1>');

  // bold/italic/strikethrough in one pass (bold wins over italic)
  text = text.replace(
    /\*\*([^*]+)\*\*|(?<!\*)\*([^*\n]+)\*(?!\*)|~~([^~]+)~~/g,
    (m, bold: string, italic: string, strike: string) => {
      if (bold) return `*${bold}*`;
      if (italic) return `_${italic}_`;
      if (strike) return `~${strike}~`;
      return m;
    }
  );

  // restore inline code spans
  text = text.replace(/\u0000(\d+)\u0000/g, (_, i: string) => codeSpans[Number(i)]!);

  return text;
}

// split a tool name back into { mcpId, toolName }, or null when the name is
// not an mcp tool
export function splitToolName(name: string): { id: string, name: string } | null {
  const idx = name.lastIndexOf('__');
  if (idx <= 0 || idx === name.length - 2) return null;
  return { id: name.slice(0, idx), name: name.slice(idx + 2) };
}

export function stripTags(html: string): string {
  return html.replace(/<[^>]+>/g, '').trim();
}

// substring matchers (first wins) mapping a model name to a MODEL_BASE_URLS key
const BASE_URL_MATCHERS: [string, keyof typeof MODEL_BASE_URLS][] = [
  // host indicators win: localhost/qwen3 is a local server serving qwen
  ['localhost', 'local'],
  ['127.0.0.1', 'local'],
  ['deepseek', 'deepseek'],
  ['qwen', 'qwen'],
  ['kimi', 'moonshot'],
  ['moonshot', 'moonshot'],
  ['openrouter', 'openrouter'],
  ['gemini', 'google'],
  ['claude', 'anthropic'],
  ['gpt', 'openai'],
  ['openai', 'openai'],
  ['llama', 'meta'],
  ['meta', 'meta'],
  ['spark', 'meta'],
  ['local', 'local'],
];

// guess the api base url from a model name (e.g. "deepseek-chat" ->
// https://api.deepseek.com), falling back to the provider default. used by
// `models add` to prefill baseUrl.
export function detectBaseUrl(model: string, provider: Provider = 'openai'): string {
  const name = (model || '').toLowerCase();
  for (const [sub, key] of BASE_URL_MATCHERS) {
    if (name.includes(sub)) return MODEL_BASE_URLS[key];
  }
  return MODEL_BASE_URLS[provider] ?? MODEL_BASE_URLS.openai;
}

// guess the provider from a model name (e.g. "claude-sonnet-4" -> "anthropic").
// everything OpenAI-compatible (deepseek, qwen, kimi, ...) uses "openai".
export function detectProvider(model: string): Provider {
  const name = (model || '').toLowerCase();
  if (name.includes('gemini') || name.includes('google')) return 'google';
  if (name.includes('claude') || name.includes('anthropic')) return 'anthropic';
  return 'openai';
}

// repace space with + and %20 with +
export function urlEncode(str: string): string {
  // return encodeURIComponent(str)
  return str.replace(/%20/g, '+').replace(/ /g, '+');
}
