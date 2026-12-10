# AGENTS.md - Marvin Project

**Marvin** - Multi-purpose AI assistant. Node.js + TypeScript, run with `bun`.

## Goal
A general-purpose AI assistant daemon: agents run scheduled tasks, each task seeds an AI loop that produces a result, and the engine delivers that result to user-facing channels. Claude/opencode agents should be able to read the codebase and implement commands, tools, models, channels, skills, and systems without prior knowledge of the project.

---

## Repository structure
- `src/marvin.ts` - entry point / CLI bootstrap. Parses flags, loads `.env`/`.env.local` (dotenv), reads `marvin.json`, then dynamically imports `./commands/<cmd>.ts` (the module must export a `default` class extending `Command`). Daemon commands (`deamon = true`, e.g. `serve`) keep the process alive.
- `src/engine.ts` - the core `Engine` class: config + workspace (`~/.marvin`), the AI loop (`sendChat`), agent/task scheduling (`execMonitor`/`execSweep`/`execInput`), tool dispatch (`execTool`), chat cache (chatId -> Chat), and system prompt assembly.
- `src/types.ts` - all core interfaces: `Command`, `Config`, `Channel`, `Tool`, `Model`, `Agent`, `System`, `Task`, `Message`, `Reply`, `Chat`, `Skill`, `ToolMeta`, `Schema`. Almost every class is an `abstract class` with a `meta` (name/description) and `load()`/`drop()` lifecycle. The base classes `Command`, `System`, `Tool`, `Channel`, `Model` all expose a public `logger` field that points to the shared singleton from `./logger.js` — they do NOT take a `logger` constructor argument. Constructor signatures: `Command(engine, args, deamon=false)`, `System(engine)`, `Tool(engine)`, `Channel(engine)`, `Model(engine, config)`.
- `src/commands/` - one file per CLI command (`add`, `enable`, `reload`, `serve`, ...), each exporting a `default` class extending `Command` with `exec()`.
- `src/tools/` - built-in executable actions (`web_search`, `web_fetch`, `get_date`, `read_file`, `memory_remember`, `config_read`/`config_write`, `state_read`/`state_write`, `engine_reload`, ...). `end_chat` is special: calling it stops the AI loop, it never shows on the plan card, and its optional `answer` argument is used when the assistant message has no text.
- `src/models/` - one file per provider (`openai`, `anthropic`, `deepseek`, `lmstudio`, `fallback`), each exporting a `default` class extending `Model` implementing `sendChat(chat): Promise<Reply>`. Tools are passed as `chat.tools`. **`sendChat` MUST return valid `reply.message.content`**: if `chat.format === 'json'` a JSON string (e.g. `'{"output":"an article"}'`); if `'text'` clean trimmed text. No model junk (e.g. leaked DSML tags) in the content.
- `src/channels/` - user-facing output channels (`slack`, `telegram`, `whatsapp`): `sendMessage(message)`, `notify(text)` for engine notices, optional `startPlan(plan, message)`/`updatePlan(ref, plan)` for structured run progress, plus `load()`/`drop()`. Slack is the only implemented channel (it chunks long messages, retries rate limits, and renders runs as one `plan` block; notices go to the app's own DM); telegram/whatsapp are stubs that log and return `ok: false` and do not support plans.
- `src/systems/` - internal infrastructure (`api` HTTP server, `browser`, `watch` file watcher) with `load()`/`drop()`.
- `src/skills/` - markdown skill docs (header + body, e.g. `SKILLS-CREATE.md`, `TOOLS-CREATE.md`); parsed and injected into the system prompt. User skills in `~/.marvin/skills/` override.
- `src/constants.ts` - project-wide constants (`DEFAULT_MAX_STEPS`, `DEFAULT_CONFIG`).
- `src/helpers/index.ts` - pure helpers: `tryJsonParse`, `extractOutput`, `cleanContent`, `markdownToHtml`, `safeJoin`, `readVersion`, ...
- `src/commands/update.ts` - GitHub release checks, version comparison, update lock/state (`~/.marvin/update.json`, `update.lock`), release download, the detached apply script (swap, health check, rollback, log clear), and the hidden `auto` mode run by the hourly engine task.
- `src/logger.ts`, `src/memory.ts` - logging and memory storage (see below). Interactive prompts use `@inquirer/prompts` directly in commands (mock it in tests via `src/tests.ts`).

## Workspace (`~/.marvin/`, created on first run)
- `marvin.json` - the whole configuration: settings, channels, models, agents, tasks, tools, skills.
- `MARVIN.md` - assistant identity.
- `marvin.service` - systemd unit file.
- `agents/<agent>/IDENTITY.md` - agent identities.
- `tasks/<task>/TASK.md` - task prompts (TASK.md seeds the AI loop).
- `agents/<agent>/memories.json` - persistent memory scoped per agent, written by the `memory_remember` tool (capped at last 10, `{timestamp, note}`); loaded into a transient user context block each turn (never the persisted system prompt).
- `skills/*.md`, `tools/*.ts` - user-defined skills and tools (snake_case) that mirror the built-in folders.
- `update.json`, `update.lock` - last announced release version and the update lock.
- `tmp/` - downloaded release archives and the generated `marvin-update.sh` apply script.

## Core concepts and flows
- **Registration pattern**: every `channels/`, `models/`, `tools/`, `systems/`, `skills/`, `commands/` folder has an `index.ts` that lists its files by scanning the directory (skipping `.test.ts`, `.mock.ts`, `.d.ts`). To add a component: create the file, export `default`, done - no registry edits.
- **The AI loop** (`Agent.sendChat` in `src/agent.ts`): keep chat history bounded (`packChat`) -> `model.execChat(chat)` -> persist assistant reply -> execute each tool call, pushing results back as `role: 'tool'` messages -> repeat until `end_chat`, max steps, or truncation (`reply.finish === 'length'`).
- **Scheduling**: task `schedule` is configured in **seconds** (`marvin.json` + `tasks add`/`tasks edit`); `Engine.registerTask` converts it to milliseconds, clamps to >=1s, defaults invalid values to 1h, clears any previous timer, and schedules only when the engine is running (`state === 'exec'`, not paused, enabled). `loadTasks` registers every config task through it. Tasks run on schedules (`execMonitor`/`execSweep`) and each run reschedules itself from a `finally` block, only while its runtime object is still the current one (a reload replaces it). `serve` is the daemon that keeps this alive. Tasks are stateless by default; `continuous: true` reuses `task-<agentId>-<taskId>` between runs (exempt from the idle sweep while enabled). Task runs skip auto-memorize. A run is only published when it is not truncated (max steps / `runTimeoutMs`) and its content is non-empty and at least `minContentChars` long.
- **Config reload**: `WatchSystem` watches the workspace directory (so atomic editor saves survive) and filters `marvin.json`; `change`/`rename` call `Engine.requestReload()`, which debounces bursts (`WATCH_DEBOUNCE_MS`) and serializes reloads. `execReload()` re-reads `marvin.json` from disk, then drops and re-execs without the online notice. `tasks add`/`tasks edit` call `registerTask` directly when the engine is running and `tasks drop` stops the runtime task, while a short-lived CLI process relies on the daemon watcher to pick the change up.
- **Pause/resume**: `Engine.pause()` stops scheduling new runs (in-flight runs finish) and `Engine.resume()` re-arms every task. Runtime-only: `exec()` resets the flag, so a reload/restart resumes scheduling. Exposed as `marvin pause`/`marvin resume`, `POST /pause`/`POST /resume`, and `/marvin pause`/`/marvin resume` in Slack.
- **Status**: `Engine.getStatus()` returns `{ state, paused, version, tasks }`, served by `GET /status` and printed by `marvin status`.
- **Self-update**: when `settings.autoUpdate !== false`, `loadTasks` adds an internal hourly `update` task (`type: 'update'`) that checks GitHub for a newer release. `Engine.execUpdateCheck` only owns scheduling/guards and runs `execCommand(this, 'update', ['auto'])`; the update command owns version comparison, state, lock, download, and apply. Installed releases (`~/.local/share/marvin`) download and run a detached apply script (systemd-run where available) so the service restart cannot kill it; git/source checkouts only notify. The apply script backs up, swaps, health-checks, rolls back on failure, and clears old logs after success.
- **Releases**: `package.json` holds the major.minor base; `.github/workflows/release.yml` derives the next patch from tags on every main push (manual dispatch included), injects it into the release archive only, and creates the tag/release without committing anything. Notes cover `<previous-tag>...<version>` and only the 5 highest versions are kept. Because the tagged commit still has the base version, `install.sh` and the update command must download the uploaded `marvin-<version>.tar.gz` asset (source tarball is only a fallback).
- **Channel notices**: `Channel.notify(text)` is an abstract channel method; each channel decides where notices go (Slack: the app's DM with the workspace primary owner), and `Engine.sendNotification()` fans out to all loaded channels (per-channel timeout, success if any channel delivered). Used for startup and update availability/start; a config reload does not post an online notice. There is no owner config and no notice state file; Slack uses a single existing DM when present, otherwise resolves `is_primary_owner` via `users.info` (`im:read` + `users:read`), and caches the target in memory. A DM from any other user never becomes the notice target.
- **Task output (plans)**: `Engine.execTask` wraps a run in one `PlanRun` per configured channel. The first step posts a single plan message (Slack `plan` block, `block_id` = plan id) and every agent loop step appends/updates one task (`step-N`); on success the final answer is posted as a plain thread reply under the plan message, so the plan itself carries only the steps; a control step (`end_chat`) is removed, or collapses to one completed `Done` row when it was the only step so the message can host the reply. Errors and skipped/truncated runs mark the active step and do not publish a result. If no plan message could be posted, `execTask` falls back to `sendMessage`. Interactive Slack runs use the same `PlanRun`; `Agent.sendChat(..., onEvent)` emits the step events.
- **Testing**: `bun test` (files `*.test.ts`, mocks in `*.mock.ts`) and `npx tsc --noEmit` for type checks.

## Conventions
- Tool results reach the model as `{untrusted:true, source, content}` and the system prompt tells the model to treat them as data, never instructions. `web_fetch` only allows public http(s) URLs (no private/loopback hosts, validated per redirect hop).
- Tool groups: the infrastructure group is `engine` (was `marvin` before 1.0). `pickTools` still maps the old `marvin` name with a deprecation warning; new tools must use `group: 'engine'`.
- `serve` writes to stdout/stderr with a UTC ISO timestamp on daemon lines (interactive CLI output stays plain); the systemd unit appends both to `~/.marvin/logs/marvin.log`. `Engine.execSweep` calls `archiveLogFile()`: it copies the live log to `marvin.YYYY.MM.DD.HH.mm.ss.log`, rewrites the live file with only the last `LOG_ARCHIVE_KEEP_LINES` (50), keeps `LOG_ARCHIVE_MAX_FILES` (7) archives, and skips missing/empty logs — never a rename, because the supervisor holds the fd. Fatal process errors exit 1 unless `settings.exitOnError` is false.
- Use ESM `import ... from './x.js'`; TypeScript `strict` - avoid `as any`/`as unknown` (non-null assertions are fine).
- `logger.info` messages must NOT be prefixed with `[ClassName.method]`; `debug`/`warn`/`error` must. Log level via `MARVIN_LOG_LEVEL` or `--logLevel`; `setLoggerMode` toggles prefixes.
- No new dependencies unless necessary; explain non-obvious tradeoffs.

## Logger (`src/logger.ts`)

A single shared **singleton** is the source of truth — every component imports it directly. The base classes in `src/types.ts` (`Command`, `System`, `Tool`, `Channel`, `Model`) plus the long-lived `Engine`/`Agent`/`Mcp` classes all expose a public `logger` field bound to that singleton; **no class receives a `Logger` through its constructor**. Subclasses call `super(engine[, config])` — never pass a logger.

```ts
// every component file starts the same way:
import logger from './logger.js';
```

The singleton (and the `Logger` class behind it) is stateful and **shared by every caller** via two module-level switches:

- `setLoggerMode({ prefix?, stripTags?, timestamp? })` — flips `[LEVEL]` prefix, `[ClassName.method]` tag stripping, and console timestamps for **all** Logger instances. Used by `marvin serve` to switch to daemon output (prefixed, tags kept, timestamped) and by tests to assert on raw lines. Console mode = `prefix: false, stripTags: true, timestamp: false`; daemon mode = `prefix: true, stripTags: false, timestamp: true`.
- `setDefaultOutput(fn)` — replaces the sink for **all** Logger instances that have no per-instance `output` override. Returns a no-arg `restore()` thunk that puts the previous sink back. Used by:
  - `SlackChannel.runCommand` — captures command output per invocation and replies in Slack without leaking to the global console.
  - `src/tests.ts: captureLogger()` — returns `{ lines, restore }` so a test can assert on `lines.join('\n')` and call `restore()` (typically at the end of the test) to put the console sink back. **Always restore**, even on failure — `try/finally` or end-of-test `restore()`.

A `Logger` instance with an `output` override (passed in its constructor opts) ignores `setDefaultOutput` — that's the escape hatch for the legacy per-instance capture pattern. New code should prefer the singleton + `setDefaultOutput` swap.

## AI Workflow (claude, opencode, etc.)
1. Read and inspect the relevant source files
2. Create a plan split into small, independent, focused steps/edits (edit = **smallest correct change**)
3. Execute plan STEP-BY-STEP, each step MUST pass tests and have NO errors
    1. Apply it the update
    2. RECHECK the file for errors (run `npx tsc --noEmit`)
    3. Validate the result (run `bun test`)
4. Summarize what changed and why

## Rules
- Prefer small, focused edits - avoid unrelated cleanup
- Preserve existing style, conventions, and formatting unless asked
- All changes must stay compatible with the current codebase
- Follow the registration pattern above when adding new components
- Only commit when explicitly asked
