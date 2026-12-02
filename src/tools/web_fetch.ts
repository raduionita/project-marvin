
import { lookup } from 'dns/promises';
import { isIP } from 'net';
import TurndownService from 'turndown';
import { XMLParser } from "fast-xml-parser";

import { Tool, type ToolMeta } from '../types.js';
import type Engine from '../engine.js';
import * as constants from '../constants.js';
import logger from '../logger.js';
import { stripTags, withRetry } from '../helpers/index.js';

// loopback / private / link-local ranges a model must not be able to reach
// through web_fetch (SSRF guard: cloud metadata, local services, LAN hosts)
function isPrivateAddress(address: string): boolean {
  // unwrap IPv4-mapped IPv6 (::ffff:127.0.0.1)
  const mapped = address.toLowerCase().match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return isPrivateAddress(mapped[1]!);

  if (isIP(address) === 4) {
    const [a, b] = address.split('.').map(Number) as [number, number];
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }

  const lower = address.toLowerCase();
  if (lower === '::' || lower === '::1') return true;
  if (lower.startsWith('fe80:')) return true;
  if (/^f[cd][0-9a-f]{2}:/.test(lower)) return true;
  return false;
}

// validate scheme + resolve the host, refusing anything that points inside the
// local network. checked before every request, so redirects are covered too.
async function assertPublicUrl(raw: string): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`web_fetch: invalid URL ${raw}`);
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`web_fetch: only http/https URLs are allowed (${url.protocol})`);
  }

  const host = url.hostname.replace(/^\[|\]$/g, '');
  const addresses = isIP(host)
    ? [host]
    : (await lookup(host, { all: true })).map((entry) => entry.address);

  if (addresses.length === 0) {
    throw new Error(`web_fetch: cannot resolve ${host}`);
  }
  for (const address of addresses) {
    if (isPrivateAddress(address)) {
      throw new Error(`web_fetch: refusing to fetch private address ${address} (${host})`);
    }
  }

  return url;
}

// fetch with manual redirects (max 5), validating every hop
async function safeFetch(raw: string): Promise<Response> {
  let current = raw;

  for (let hop = 0; hop <= 5; hop++) {
    const target = await assertPublicUrl(current);
    const response = await fetch(target, { redirect: 'manual', signal: AbortSignal.timeout(5_000) });

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (!location) return response;
      current = new URL(location, target).toString();
      continue;
    }

    return response;
  }

  throw new Error('web_fetch: too many redirects');
}

export default class WebFetchTool extends Tool {
  public meta: ToolMeta = {
    type: 'function',
    group: 'web',
    function: {
      name: 'web_fetch',
      description: 'Fetch content of a web page, API or RSS feed. If blocked, fails, or empty, try `web_browse`.',
      parameters: {
        type: 'object',
        properties: {
          url: {
            type: 'string',
            description: 'URL to fetch',
          }
        },
        required: ['url'],
      }
    },
  }

  private turndown: TurndownService = new TurndownService({ headingStyle: 'atx', hr: '---', codeBlockStyle: 'fenced' });

  constructor(engine: Engine) {
    super(engine);
    this.turndown.remove([
      'script',
      'style',
      'head',
      'aside',
      'nav',
      'footer',
      'iframe',
      'noscript',
      'meta',
      'link',
      'button',
      'canvas',
      'audio',
      'video',
      'source',
      'track',
      'embed',
      'object',
      'picture',
      'colgroup',
      'form', 'input', 'select', 'textarea', 'optgroup', 'option', 'label', 'fieldset',
      'map', 'area',
      'template',
      'dialog',
    ]);
  }

  public async call(args: { url: string }) {
    logger.debug('[WebFetchTool.call]', args.url.slice('https://'.length, 64));

    const { contentType, text } = await withRetry(async () => {
      const response = await safeFetch(args.url);
      // retry transient server errors, not client errors
      if (response.status === 429 || response.status >= 500) {
        throw new Error(`web_fetch: ${args.url} responded with ${response.status}`);
      }
      const contentType = response.headers.get('content-type') || '';
      const text = await response.text();
      return { contentType, text };
    }, {
      // policy rejections (bad scheme, private address) are final: retrying
      // cannot help, only delay the failure
      shouldRetry: (err) => !/^web_fetch: (invalid URL|only http|refusing|cannot resolve|too many redirects)/.test((err as Error).message),
    });

    let result: string;

    if (contentType.includes('text/html')) {
      result = this.turndown.turndown(text);
    } else if (contentType.includes('application/json')) {
      try {
        result = JSON.stringify(JSON.parse(text));
      } catch {
        logger.warn('[WebFetchTool.call]', 'JSON error:', text);
        result = text;
      }
    } else if (contentType.includes('rss+xml') || contentType.includes('xml')) {
      const limit = 10;
      const parser = new XMLParser();
      const doc = parser.parse(text);

      // navigate to channel items (RSS 2.0) or feed entries (Atom)
      const channel = doc?.rss?.channel || doc?.feed;
      const rawItems = channel?.item || channel?.entry || [];
      const items: Record<string, string>[] = Array.isArray(rawItems) ? rawItems : [rawItems];

      const lines = items.slice(0, limit).map((item) => {
        const title = item.title || '';
        const rawLink = item.link;
        const link = typeof rawLink === 'object' ? rawLink['@_href'] || '' : rawLink || '';
        const description = stripTags(item.description || item.summary || item.content || '');
        return `## ${title}\n${link}\n${description}`;
      });

      result = lines.join('\n\n');
    } else {
      // text/plain and anything else
      result = text;
    }

    return { 
      result: result.slice(0, constants.MAX_TOOL_RESULT_CHARS),
    };
  }
}
