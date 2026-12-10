# mArvIn

> **mArvIn** — your extensible AI sidekick and autonomous agent runner with tool calling, MCP connectivity, multi-channel support (Slack), and scheduled task automation.

---

## Prerequisites & Dependencies

Marvin requires **Bun**, **Node.js**, and a local **Chromium** or **Google Chrome** installation for web search and browser automation. Marvin drives the system browser with `puppeteer-core` and the `puppeteer-extra` stealth plugin; no browser is bundled or downloaded by the app. The release installer (`install.sh`) uses an existing browser or attempts a best-effort package install.

### 1. macOS

1. **Install Bun:**
   ```bash
   curl -fsSL https://bun.sh/install | bash
   # or via Homebrew:
   brew install oven-sh/bun/bun
   ```
2. **Install Node.js:**
   ```bash
   brew install node
   ```
3. **Install Chromium or Google Chrome:**
   ```bash
   brew install --cask chromium
   # or: brew install --cask google-chrome
   ```

---

### 2. Linux (Ubuntu / Debian)

1. **Install Bun:**
   ```bash
   curl -fsSL https://bun.sh/install | bash
   # ensure bun is in your PATH:
   export PATH="$HOME/.bun/bin:$PATH"
   ```
2. **Install Node.js:**
   ```bash
   sudo apt update
   sudo apt install -y nodejs npm curl wget git
   ```
3. **Install Chromium:**
   ```bash
   sudo apt install -y chromium
   # if your distro only ships the transitional package:
   sudo apt install -y chromium-browser
   ```
   Package managers pull the required runtime libraries automatically. On RHEL/Fedora use `sudo dnf install -y chromium`; on Arch use `sudo pacman -S chromium`.

---

### 3. Windows

> [!TIP]
> **WSL2 Recommended:** For the smoothest experience on Windows, running Marvin inside **WSL2 (Ubuntu)** is recommended (follow the Linux steps above).

If running natively on Windows PowerShell:

1. **Install Bun:**
   ```powershell
   powershell -c "irm bun.sh/install.ps1 | iex"
   ```
2. **Install Node.js:**
   ```powershell
   winget install OpenJS.NodeJS
   # or download from https://nodejs.org
   ```
3. **Install Google Chrome or Chromium** from their official sites.

### Browser behavior

The browser starts automatically; no configuration is required. Marvin resolves a browser in this order:

1. `CHROME_PATH`
2. `PUPPETEER_EXECUTABLE_PATH`
3. `google-chrome`, `google-chrome-stable`, `chromium`, `chromium-browser`, or `chrome` on `PATH`
4. well-known install locations (macOS app bundles, Linux `/usr/bin`, Windows Program Files)

If no browser is found, Marvin warns and keeps running with the web tools disabled. The engine monitor health-checks the running browser and relaunches it if it dies. Old `settings.browser` keys in `marvin.json` are ignored. `web_fetch` independently refuses loopback, private (RFC1918), and link-local addresses.

---

## Getting Started Locally

Simple step-by-step guide to clone, configure, and run Marvin locally:

### 1. Clone the repository
```bash
git clone https://github.com/raduionita/project-marvin.git
cd project-marvin
```

### 2. Install dependencies
```bash
bun install
```

### 3. Initialize workspace & default configuration
Run the installer command to generate `~/.marvin/` workspace directories, `marvin.json`, and `MARVIN.md`:
```bash
bun run src/marvin.ts install
```

### 4. Configure API keys & environment
Create a `.env` or `.env.local` file in the project root:
```bash
cp .env .env.local
```

Add your provider credentials:
```env
# Models (configure at least one)
OPENAI_API_KEY=your-openai-api-key
DEEPSEEK_API_KEY=your-deepseek-api-key

# Optional: Slack Integration (Socket Mode)
SLACK_BOT_TOKEN=xoxb-...
SLACK_APP_TOKEN=xapp-...

# Optional: Log level (debug, info, warn, error)
MARVIN_LOG_LEVEL=info
```

### 5. Verify the installation
Run the test suite to ensure everything is operating cleanly:
```bash
bun test
```

### 6. Start Marvin
Start the daemon locally:
```bash
bun run serve
# or: bun run src/marvin.ts serve
```

---

## CLI Usage

You can interact with Marvin using the CLI entrypoint (`bun run src/marvin.ts <command>`):

```bash
# General help
bun run src/marvin.ts help

# Start daemon server
bun run src/marvin.ts serve

# Manage agents
bun run src/marvin.ts agents list
bun run src/marvin.ts agents add
bun run src/marvin.ts agents edit <agentId>

# Manage tasks
bun run src/marvin.ts tasks list
bun run src/marvin.ts tasks add
bun run src/marvin.ts tasks edit <taskId>
bun run src/marvin.ts tasks drop

# Manage Model Context Protocol (MCP) servers
bun run src/marvin.ts mcps list
bun run src/marvin.ts mcps add
bun run src/marvin.ts mcps info <mcpId>

# Manage tools & skills
bun run src/marvin.ts tools list
bun run src/marvin.ts skills list

# Server status & diagnostics
bun run src/marvin.ts status
bun run src/marvin.ts logs -n 50
bun run src/marvin.ts reload
bun run src/marvin.ts pause
bun run src/marvin.ts resume

# Self-update (release installs)
bun run src/marvin.ts update check
bun run src/marvin.ts update
```

`pause` stops scheduling new task runs; a run already in flight finishes. `resume` re-arms every task. Pause is runtime-only: a reload or restart resumes scheduling. From the HTTP API use `POST /pause` and `POST /resume` (bearer token required), and `GET /status` reports `{ state, paused, version, tasks }`.

### Releases

`package.json` holds the **major.minor base** (e.g. `1.0.0`); the patch is derived from tags, so you only edit it when you want a new minor. On every push to `main` (and manual dispatch), `.github/workflows/release.yml` computes the next patch for that minor, writes it into the release archive only, and creates a tag/release. Nothing is committed, so CI never touches `main` and local `package.json` edits cannot conflict. Notes are generated for `<previous-tag>...<version>`, and only the 5 highest versions are kept. Because the tag points at your commit (which still says `1.0.0`), `install.sh` and the update command download the uploaded `marvin-<version>.tar.gz` asset rather than the source tarball.

### Tasks and memory

Tasks are stateless by default: every run starts from a clean chat. Set `"continuous": true` on a task (or answer yes to the `tasks add` prompt) to reuse `task-<agentId>-<taskId>` between runs. Continuous chats are exempt from the 1h idle sweep while the task is enabled; disabling or removing the task lets the chat expire. The `task-` chat-id prefix is reserved.

`schedule` is in seconds (`3600` = hourly); the engine converts it to milliseconds, clamps values below 1s, and falls back to the 1h default for missing or invalid values.

Long-term memory (the `memory_remember` tool, `~/.marvin/agents/<agent>/memories.json`) is separate from task continuity. It is injected into a transient user context block on every turn, never into the persisted system prompt, so the prompt prefix stays cacheable. Scheduled task runs do not auto-memorize; an agent can call `memory_remember` explicitly when a task produces a durable fact.

Each task can also bound a run: `maxSteps` (1-100, default 20), `runTimeoutMs` (60s-1h, default 30min) and `minContentChars` (default 0). A task result is only delivered when the run completed, produced non-empty content, and reached `minContentChars` — partial (step/time-limited) or empty results are logged and never published.

Task changes are picked up automatically: the daemon watches `~/.marvin/marvin.json` and reloads after a short debounce. `tasks add`, `tasks edit` and `tasks drop` schedule/update/stop immediately when they run inside a loaded engine; from the CLI they write the config and the daemon watcher takes over. `tasks edit` prompts for every field with the current value pre-filled (the agent is a dropdown and the schedule/run timeout use a seconds/minutes/hours picker that is converted back to seconds/milliseconds), and `tasks drop` removes the config entry and its saved `TASK.md`. Each run is delivered as one live `plan` message: one task per agent loop step, and the final answer is posted as a thread reply under that message.

### Channels

Slack is the only implemented channel. Each mention or scheduled task run is rendered as one `plan` block: the first step posts the plan message and every agent loop step adds/updates a task (`step-N`) in the same message (`block_id` = plan id); the final answer is posted as a plain threaded reply under that message, so the card keeps only the steps. On success the plan message plus its answer reply are the output. If Slack rejects the plan block, the run falls back to chunked markdown with a compact context footer. Rate limits (`ratelimited` / HTTP 5xx) are retried with backoff. Slash commands (`/marvin <command>`) run non-interactive commands and reply with their output; daemon-mutating commands and interactive subcommands (`add`, `edit`, `chat`, `use`, `drop`, ...) are rejected with a hint, so the daemon can never block on stdin. `telegram` and `whatsapp` are stubs: they log a warning and return `ok: false` instead of posting.

Engine notices (startup, post-update restart, update availability) are a channel concern: `Engine.sendNotification(text)` fans out to every loaded channel and a channel implements `notify()` to decide where its notices go. No owner is configured. Slack posts to the app's DM with the workspace **primary owner**: it uses the only existing DM when there is one, otherwise resolves the owner from `users.info` (`is_primary_owner`) and caches that target in memory. After a restart it re-resolves from Slack. DMs from other users never become the notice target. Scopes: `chat:write` is required, `im:read` is needed to list DMs, and `users:read` is needed to identify the primary owner when multiple DMs exist. `telegram` and `whatsapp` stubs return `false` until implemented.

### Operations

The systemd unit appends the daemon's stdout/stderr to `~/.marvin/logs/marvin.log` (`StandardOutput=append:` / `StandardError=append:`). On every sweep the daemon copies that file to `marvin.YYYY.MM.DD.HH.mm.ss.log` and rewrites the live file with only its **last 50 lines**, keeping the **7** newest archives and skipping empty logs. `marvin logs` tails the live file and `marvin logs clear` empties only it; `marvin update` removes the archives after a successful update. Daemon console/journal lines carry a UTC second-precision timestamp, e.g. `[2026-12-03T15:42:43] [WRN] [BrowserSystem.load] ...`; interactive CLI commands stay un-timestamped. Fatal `uncaughtException` / `unhandledRejection` exit with code 1 so systemd restarts the daemon (`Restart=always`); set `settings.exitOnError: false` to keep running instead.

---

## Server Deployment (Linux systemd)

For persistent deployment on a Linux server, run the automated installation script:

```bash
curl -fsSL https://raw.githubusercontent.com/raduionita/project-marvin/refs/heads/main/install.sh | bash
```

This installs Bun, registers a user-level systemd unit (`~/.config/systemd/user/marvin.service`), and creates the `marvin` wrapper executable in `~/.local/bin/marvin`.

Manage the service with:
```bash
systemctl --user status marvin
journalctl --user -u marvin -f
```
