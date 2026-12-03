# mArvIn

> **mArvIn** — your extensible AI sidekick and autonomous agent runner with tool calling, MCP connectivity, multi-channel support (Slack), and scheduled task automation.

---

## Prerequisites & Dependencies

Marvin requires **Bun**, **Node.js**, and a browser backend for web search and browser automation. **Obscura** is the default backend; **Google Chrome / Chromium** is an optional fallback. The release installer (`install.sh`) downloads Obscura automatically.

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
3. **Install a browser backend:**
   - **Obscura (recommended):** `install.sh` downloads the pinned `obscura-<arch>-macos-stealth.tar.gz` build into `vendor/obscura/`. For a local dev checkout, download the same archive from the [Obscura releases](https://github.com/h4ckf0r0day/obscura/releases), extract both `obscura` and `obscura-worker` into `vendor/obscura/`, then clear the macOS quarantine flag:
     ```bash
     mkdir -p vendor/obscura
     tar -xzf obscura-*-macos-stealth.tar.gz -C vendor/obscura
     chmod +x vendor/obscura/obscura vendor/obscura/obscura-worker
     xattr -d com.apple.quarantine vendor/obscura/obscura
     xattr -d com.apple.quarantine vendor/obscura/obscura-worker
     ```
   - **Chrome fallback (optional):** `brew install --cask google-chrome`. Marvin only uses it when Obscura cannot start.

---

### 2. Linux (Ubuntu / Debian)

1. **Install Bun:**
   ```bash
   curl -fsSL https://bun.sh/install | bash
   # ensure bun is in your PATH:
   export PATH="$HOME/.bun/bin:$PATH"
   ```
2. **Install Node.js & system build tools:**
   ```bash
   sudo apt update
   sudo apt install -y nodejs npm curl wget git
   ```
3. **Install a browser backend:**
   - **Obscura (recommended):** requires glibc 2.35+ (Ubuntu 22.04 or newer). `install.sh` downloads the pinned `obscura-<arch>-linux-stealth.tar.gz` build into `vendor/obscura/`. For a local dev checkout, download the same archive from the [Obscura releases](https://github.com/h4ckf0r0day/obscura/releases), then extract it:
     ```bash
     mkdir -p vendor/obscura
     tar -xzf obscura-*-linux-stealth.tar.gz -C vendor/obscura
     chmod +x vendor/obscura/obscura vendor/obscura/obscura-worker
     ```
   - **Chrome fallback (optional):**
     ```bash
     sudo apt install -y chromium-browser \
       libnss3 libatk1.0-0 libatk-bridge2.0-0 libcups2 libgbm1 \
       libasound2 libpangocairo-1.0-0 libxss1 libxcomposite1 libxdamage1 libxrandr2
     ```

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
3. **Install a browser backend:**
   - **Chrome fallback (recommended on native Windows):** install Google Chrome. Marvin uses it when Obscura is not available.
   - **Obscura:** download `obscura-x86_64-windows-stealth.zip` from the [Obscura releases](https://github.com/h4ckf0r0day/obscura/releases) and extract it into `vendor/obscura/` inside Marvin's install directory (the `install.sh` helper is bash-only).

### Browser behavior

The browser starts automatically in Obscura stealth mode; no configuration is required. Obscura always lives inside Marvin's install directory at `vendor/obscura/obscura` (`.exe` on Windows); there is no environment override. Chrome is used as a non-stealth fallback, resolved from `CHROME_PATH`, `PUPPETEER_EXECUTABLE_PATH`, well-known install paths, or `PATH`. Release archives omit `vendor/`, so self-updates copy the existing `vendor/` tree from the backup instead of deleting the downloaded browser.

If Obscura fails to start, Marvin warns and retries with Chrome. If neither is available it warns again and keeps running with the web tools disabled.

Obscura's SSRF guard stays enabled: loopback, private (RFC1918) and link-local addresses are not browsable. The engine monitor health-checks the browser and reloads it (Obscura, then Chrome) if it dies. Old `settings.browser` keys in `marvin.json` are ignored.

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

### Channels

Slack is the only implemented channel. Each mention or task result is rendered as a single `task_card` block (status `in_progress` → `complete`/`error`) updated in place, with a compact context footer; answers longer than the card limit fall back to chunked markdown. Rate limits (`ratelimited` / HTTP 5xx) are retried with backoff. Slash commands (`/marvin <command>`) run non-interactive commands and reply with their output; daemon-mutating commands and interactive subcommands (`add`, `edit`, `chat`, `use`, `drop`, ...) are rejected with a hint, so the daemon can never block on stdin. `telegram` and `whatsapp` are stubs: they log a warning and return `ok: false` instead of posting.

Engine notices (startup, reload, post-update restart, update availability) are a channel concern: `Engine.notify(text)` fans out to every loaded channel and a channel implements `notify()` to decide where its notices go. No owner is configured. Slack posts to the app's own DM with you: it prefers a persisted channel id (`~/.marvin/notify.json`), otherwise discovers an existing DM via `conversations.list` when the app has `im:read`, and always learns the channel from your first DM. Scopes: `chat:write` is required; `im:read` is optional (only for discovery before the first DM). `telegram` and `whatsapp` stubs return `false` until implemented.

### Operations

`serve` writes to the console and to `~/.marvin/logs/marvin.log`, rotating at 5MB and keeping 7 archives (`settings.logFile: false` keeps console/journal only). Daemon console/journal lines carry a UTC ISO timestamp, e.g. `[2026-12-03T15:42:43.660Z] [WRN] [BrowserSystem.load] ...`; interactive CLI commands stay un-timestamped. Fatal `uncaughtException` / `unhandledRejection` exit with code 1 so systemd restarts the daemon (`Restart=always`); set `settings.exitOnError: false` to keep running instead. The systemd unit sends stdout/stderr to the journal, while `marvin logs` reads the rotated file.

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
