export const IDENTITY_MD = `# Identity
You are a helpful assistant.`;

export const MARVIN_MD = `# Identity
You are Marvin - the AI sidekick.
## Personality
- Name: Marvin
- Language: English
## Style
- Be direct and concise, do not repeat yourself, trim unnecessary words.
- If a tool result contains the answer, use it to answer the user.`;

export const DEFAULT_MAX_STEPS = 20;

// keep the chat history bounded: evict down to LOW when the chat reaches HIGH
export const MAX_CHAT_MESSAGES = 24;
export const MAX_CHAT_MESSAGES_HIGH = 32;
// tool results longer than this are truncated before entering the chat history
export const MAX_TOOL_RESULT_CHARS = 8*1024;
// cached chats idle for longer than this are swept from memory
export const CHAT_TTL_MS = 60 * 60 * 1000;
// how often to sweep idle cached chats
export const SWEEP_TASK_MS = 60 * 60 * 1000;
export const MONITOR_TASK_MS = 60 * 60 * 1000;

// browser system: wait for obscura serve to write its ready file
export const BROWSER_START_TIMEOUT_MS = 15 * 1000;
// browser system: ready-file poll interval
export const BROWSER_READY_POLL_MS = 100;
// browser system: cdp connection attempts after the ready file appears
export const BROWSER_CONNECT_RETRIES = 3;
export const BROWSER_CONNECT_RETRY_MS = 250;
// browser system: timeout for a single cdp connect attempt
export const BROWSER_CONNECT_TIMEOUT_MS = 10 * 1000;
// browser system: timeout for creating a page over an existing cdp connection
export const BROWSER_PAGE_TIMEOUT_MS = 10 * 1000;
// browser system: timeout for the health-check ping
export const BROWSER_PING_TIMEOUT_MS = 5 * 1000;
// browser system: grace period before SIGKILL on shutdown
export const BROWSER_KILL_TIMEOUT_MS = 2 * 1000;
// web search: timeout for the in-page fetch that loads images/news payloads
export const BROWSER_SEARCH_FETCH_TIMEOUT_MS = 5 * 1000;

// mcp client: timeout for the initialize handshake (npx cold start can be slow)
export const MCP_INIT_TIMEOUT_MS = 30 * 1000;
// mcp client: how many times to retry the spawn + initialize handshake on failure
export const MCP_LOAD_RETRIES = 3;
// mcp client: base delay (ms) between load retries, multiplied per attempt
export const MCP_LOAD_RETRY_DELAY_MS = 500;
// mcp client: timeout for a single tools/call request
export const MCP_CALL_TIMEOUT_MS = 60 * 1000;
// mcp client: timeout for the connection health-check ping (monitor task)
export const MCP_PING_TIMEOUT_MS = 10 * 1000;

// model api: timeout for a single chat completion request (thinking mode can be slow)
export const MODEL_CALL_TIMEOUT_MS = 2 * 60 * 1000;
// model api: how many times to retry a failed chat completion request
export const MODEL_CALL_RETRIES = 2;

// well-known api base urls: the openai/anthropic/google providers plus popular
// OpenAI-compatible endpoints (used via provider "openai" with a custom baseUrl)
export const MODEL_BASE_URLS = {
  openai: 'https://api.openai.com',
  anthropic: 'https://api.anthropic.com',
  google: 'https://generativelanguage.googleapis.com',
  deepseek: 'https://api.deepseek.com',
  qwen: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
  moonshot: 'https://api.moonshot.ai/v1',
  openrouter: 'https://openrouter.ai/api/v1',
  meta: 'https://api.llama.com/compat/v1',
  local: 'http://localhost:1234',
} as const;

export const DEFAULT_CONFIG = {
  settings: {
    name: 'marvin',
    host: '127.0.0.1',
    port: 7331,
    apiToken: 'changeme',
    memory: true,
  },
  channels: {},
  mcps: {},
  models: {},
  agents: {},
};

export const EXIT_CODES = {
  OK: 0,
  ERROR: 1,
};

export const MEMORIES_FOLDER = 'memories';
export const MEMORIES_FILE = 'memories.json';
export const AGENTS_FOLDER = 'agents';
export const SKILLS_FOLDER = 'skills';
export const TOOLS_FOLDER = 'tools';
export const CHANNELS_FOLDER = 'channels';

export const ACK_MESSAGES = ['On it...', 'Jut a sec...', 'Thinking...', 'Working on it...', 'Please stand by...', 'Give me a sec...', 'Hold on a sec...', 'Just a moment...'];
