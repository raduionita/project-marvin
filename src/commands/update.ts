import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import { join } from 'path';
import { spawn, spawnSync } from 'child_process';

import { Command } from '../types';
import logger from '../logger.js';
import * as constants from '../constants.js';
import { readVersion } from '../helpers/index.js';

// a GitHub release, normalized for the updater
export interface Release {
  tag: string;
  version: string;
  tarballUrl: string;
  htmlUrl: string;
}

export interface UpdateState {
  // the newest version the channel has already been notified about
  notified?: string;
  // timestamp of the last successful check
  checked?: number;
}

// strip the leading "v" from a release tag ("v1.2.3" -> "1.2.3")
export function normalizeVersion(tag: string): string {
  return String(tag || '').trim().replace(/^v/i, '');
}

// compare two dotted versions, numeric segments only: <0, 0, >0
export function compareVersions(a: string, b: string): number {
  const parse = (value: string): number[] => normalizeVersion(value)
    .split('.')
    .map(part => {
      const n = parseInt(part, 10);
      return Number.isFinite(n) ? n : 0;
    });

  const left = parse(a);
  const right = parse(b);
  const length = Math.max(left.length, right.length);

  for (let i = 0; i < length; i++) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0);
    if (diff !== 0) return diff < 0 ? -1 : 1;
  }
  return 0;
}

export function isNewer(latest: string, current: string): boolean {
  return compareVersions(latest, current) > 0;
}

// GitHub /releases/latest payload -> normalized release (undefined if invalid)
export function parseRelease(json: unknown): Release | undefined {
  if (!json || typeof json !== 'object') return undefined;
  const data = json as Record<string, unknown>;
  const tag = typeof data.tag_name === 'string' ? data.tag_name : '';
  const version = normalizeVersion(tag);

  // prefer the archive uploaded by the release workflow: the tagged commit is
  // the base version (major.minor), the patch only exists in that artifact
  const assets = Array.isArray(data.assets) ? data.assets : [];
  const archiveName = `marvin-${version}.tar.gz`;
  const asset = assets.find((item) => {
    if (!item || typeof item !== 'object') return false;
    const entry = item as Record<string, unknown>;
    return entry.name === archiveName && typeof entry.browser_download_url === 'string';
  }) as Record<string, unknown> | undefined;

  const assetUrl = asset && typeof asset.browser_download_url === 'string' ? asset.browser_download_url : '';
  const tarballUrl = assetUrl || (typeof data.tarball_url === 'string' ? data.tarball_url : '');
  if (!tag || !tarballUrl) return undefined;

  return {
    tag,
    version,
    tarballUrl,
    htmlUrl: typeof data.html_url === 'string' ? data.html_url : '',
  };
}

// newest published release for the configured repo
export async function fetchLatestRelease(): Promise<Release> {
  const url = `https://api.github.com/repos/${constants.GITHUB_OWNER}/${constants.GITHUB_REPO}/releases/latest`;
  const response = await fetch(url, {
    headers: {
      'Accept': 'application/vnd.github+json',
      'User-Agent': `marvin/${readVersion()}`,
    },
    signal: AbortSignal.timeout(constants.UPDATE_REQUEST_TIMEOUT_MS),
  });

  if (!response.ok) {
    throw new Error(`GitHub release check failed: ${response.status} ${response.statusText}`);
  }

  const release = parseRelease(await response.json());
  if (!release) throw new Error('GitHub returned an invalid release payload');
  return release;
}

// true when this process runs from the release install (not a git checkout)
export function isInstalled(root: string): boolean {
  try {
    return root.replace(/\/+$/, '') === constants.INSTALL_DIR.replace(/\/+$/, '');
  } catch {
    return false;
  }
}

export function readUpdateState(work: string): UpdateState {
  try {
    return JSON.parse(readFileSync(join(work, 'update.json'), 'utf8')) as UpdateState;
  } catch {
    return {};
  }
}

export function writeUpdateState(work: string, state: UpdateState): void {
  try {
    writeFileSync(join(work, 'update.json'), JSON.stringify(state, null, 2));
  } catch (err) {
    logger.warn('[UpdateCommand.writeUpdateState]', 'failed to persist update state:', err);
  }
}

// one updater at a time; a stale lock (crashed updater) expires after 2h
export function acquireUpdateLock(work: string): boolean {
  const file = join(work, 'update.lock');
  try {
    if (existsSync(file) && Date.now() - statSync(file).mtimeMs > constants.UPDATE_LOCK_MS) {
      rmSync(file, { force: true });
    }
    writeFileSync(file, String(process.pid), { flag: 'wx' });
    return true;
  } catch {
    return false;
  }
}

export function releaseUpdateLock(work: string): void {
  try {
    rmSync(join(work, 'update.lock'), { force: true });
  } catch { }
}

// download the release archive into the workspace tmp folder
export async function downloadRelease(work: string, release: Release): Promise<string> {
  const dir = join(work, 'tmp');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `update-${release.version}.tar.gz`);

  const response = await fetch(release.tarballUrl, {
    headers: {
      'Accept': 'application/octet-stream',
      'User-Agent': `marvin/${readVersion()}`,
    },
    signal: AbortSignal.timeout(constants.UPDATE_DOWNLOAD_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`release download failed: ${response.status} ${response.statusText}`);
  }

  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.length === 0) throw new Error('release archive is empty');
  writeFileSync(file, buffer);
  return file;
}

// single-quote a value for safe embedding in the apply script
function quote(value: string | number): string {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

export interface ApplyScriptOptions {
  root: string;
  work: string;
  archive: string;
  version: string;
  bun: string;
  port: number;
}

// detached shell script that swaps the release safely. it must run outside
// the marvin service cgroup, otherwise stopping marvin kills the updater too.
export function buildApplyScript(options: ApplyScriptOptions): string {
  const { root, work, archive, version, bun, port } = options;

  return `#!/bin/sh
set -eu

ROOT=${quote(root)}
WORK=${quote(work)}
ARCHIVE=${quote(archive)}
VERSION=${quote(version)}
BUN=${quote(bun)}
PORT=${quote(port)}
BACKUP="\${ROOT}.bak"

log() { echo "[update] $*"; }

has_service() {
  command -v systemctl >/dev/null 2>&1 && systemctl --user is-enabled marvin >/dev/null 2>&1
}

restart() {
  if has_service; then
    mkdir -p "$HOME/.config/systemd/user"
    if [ -f "$ROOT/marvin.service" ]; then
      cp "$ROOT/marvin.service" "$HOME/.config/systemd/user/marvin.service"
    fi
    systemctl --user daemon-reload || true
    systemctl --user restart marvin || true
  fi
}

healthy() {
  # no systemd service (dev/manual run): the swap itself is the success
  if ! has_service; then return 0; fi

  i=0
  while [ "$i" -lt 30 ]; do
    if systemctl --user is-active --quiet marvin; then
      if ! command -v curl >/dev/null 2>&1; then return 0; fi
      if curl -fsS --max-time 2 "http://127.0.0.1:$PORT/_health" >/dev/null 2>&1; then
        return 0
      fi
    fi
    i=$((i + 1))
    sleep 1
  done
  return 1
}

rollback() {
  log "update failed, rolling back"
  if has_service; then systemctl --user stop marvin || true; fi
  rm -rf "$ROOT"
  mv "$BACKUP" "$ROOT"
  restart
  rm -f "$WORK/update.lock"
  exit 1
}

if has_service; then systemctl --user stop marvin || true; fi

rm -rf "$BACKUP"
if ! mv "$ROOT" "$BACKUP"; then
  log "cannot move current install out of the way"
  restart
  rm -f "$WORK/update.lock"
  exit 1
fi

mkdir -p "$ROOT"
if ! tar -xzf "$ARCHIVE" -C "$ROOT" --strip-components=1; then rollback; fi

# release archives never contain vendor/ (obscura is downloaded by install.sh),
# so carry the existing binaries over instead of deleting them on every update
if [ -d "$BACKUP/vendor" ]; then
  mkdir -p "$ROOT/vendor"
  if ! cp -a "$BACKUP/vendor/." "$ROOT/vendor/"; then rollback; fi
fi

if ! (cd "$ROOT" && "$BUN" install --frozen-lockfile); then rollback; fi

restart
if ! healthy; then rollback; fi

# the new version is healthy: drop the previous install, the archive, and the
# old logs (they belong to the version that was just replaced)
rm -rf "$BACKUP" "$ARCHIVE"
: > "$WORK/logs/marvin.log" 2>/dev/null || true
rm -f "$WORK/logs/marvin.log".* 2>/dev/null || true
rm -f "$WORK/update.lock"

log "updated to v$VERSION"
`;
}

export function writeApplyScript(work: string, script: string): string {
  const dir = join(work, 'tmp');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'marvin-update.sh');
  writeFileSync(file, script, { mode: 0o700 });
  return file;
}

// start the apply script in the background. on systemd hosts it runs in its
// own transient unit, so stopping/restarting marvin cannot kill the updater.
export function spawnApply(script: string): boolean {
  const systemd = process.platform === 'linux'
    && existsSync('/run/systemd/system')
    && spawnSync('systemd-run', ['--version'], { stdio: 'ignore' }).status === 0;

  const child = systemd
    ? spawn('systemd-run', [
      '--user',
      '--collect',
      `--unit=marvin-update-${Date.now()}`,
      '--property=Type=oneshot',
      '/bin/sh',
      script,
    ], { detached: true, stdio: 'ignore' })
    : spawn('/bin/sh', [script], { detached: true, stdio: 'ignore' });

  child.on('error', (err) => {
    logger.error('[UpdateCommand.spawnApply]', 'failed to start update script:', err);
  });
  child.unref();
  return true;
}

// `marvin update` replaces the installed release with the latest GitHub
// release, using a detached script so stopping the daemon cannot kill it
export default class UpdateCommand extends Command {
  async exec() {
    logger.debug('[UpdateCommand.exec]');

    switch (this.args[0] || '') {
      case 'help':
        this.execHelp();
      break;
      case 'check':
        await this.execCheck();
      break;
      case 'auto':
        await this.execAutoCheck();
      break;
      case '':
        await this.execUpdate();
      break;
      default:
        logger.error('[UpdateCommand.exec]', `unknown command: ${this.args[0]}`);
        this.execHelp();
      break;
    }
  }

  execHelp() {
    logger.info('usage: marvin update [command]');
    logger.info('commands:');
    logger.info('  help  ', 'show this help');
    logger.info('  check ', 'check for a newer release without installing it');
    logger.info('        ', 'download and install the latest release, then restart the service');
  }

  async execCheck(): Promise<void> {
    const current = readVersion(this.engine.root);
    try {
      const release = await fetchLatestRelease();
      if (isNewer(release.version, current)) {
        logger.info(`update available: v${release.version} (current ${current})`);
      } else {
        logger.info(`marvin is up to date: v${current}`);
      }
    } catch (err) {
      logger.error('[UpdateCommand.execCheck]', 'update check failed:', (err as Error).message);
    }
  }

  // hourly check run by the engine; not exposed in the CLI help
  async execAutoCheck(): Promise<void> {
    logger.debug('[UpdateCommand.execAutoCheck]');

    const current = readVersion(this.engine.root);
    const release = await fetchLatestRelease();

    if (!isNewer(release.version, current)) {
      logger.debug('[UpdateCommand.execAutoCheck]', `up to date (${current})`);
      return;
    }

    logger.info('[UpdateCommand.execAutoCheck]', `new release ${release.tag} (current ${current})`);
    const installed = isInstalled(this.engine.root);
    const autoUpdate = this.engine.config.settings.autoUpdate !== false;

    if (!installed) {
      await this.notifyRelease(release, 'auto-update skipped (source checkout)');
    } else if (!autoUpdate) {
      await this.notifyRelease(release, 'set settings.autoUpdate=true to install');
    } else if (!acquireUpdateLock(this.engine.work)) {
      logger.info('[UpdateCommand.execAutoCheck]', 'update already in progress, skipping');
    } else {
      await this.applyRelease(release);
    }
  }

  // notify every channel about a release once per version
  protected async notifyRelease(release: Release, note: string): Promise<void> {
    const state = readUpdateState(this.engine.work);
    if (state.notified === release.version) return;

    const sent = await this.engine.notify(`Marvin v${release.version} is available (current ${readVersion(this.engine.root)}, ${note}).`);
    if (sent) {
      writeUpdateState(this.engine.work, { ...state, notified: release.version, checked: Date.now() });
    }
  }

  // download + start the detached apply script, keeping the lock on success
  protected async startApply(release: Release): Promise<void> {
    const archive = await downloadRelease(this.engine.work, release);
    const script = buildApplyScript({
      root: this.engine.root,
      work: this.engine.work,
      archive,
      version: release.version,
      bun: process.execPath,
      port: this.engine.config.settings.port || 7331,
    });
    const file = writeApplyScript(this.engine.work, script);
    spawnApply(file);
  }

  // apply a release found by the hourly check
  protected async applyRelease(release: Release): Promise<void> {
    try {
      await this.startApply(release);

      const state = readUpdateState(this.engine.work);
      writeUpdateState(this.engine.work, { ...state, notified: release.version, checked: Date.now() });
      await this.engine.notify(`Marvin v${release.version} is installing and will restart shortly.`);
      logger.info('[UpdateCommand.execAutoCheck]', `update to ${release.tag} started`);
    } catch (err) {
      releaseUpdateLock(this.engine.work);
      logger.error('[UpdateCommand.execAutoCheck]', 'failed to start update:', (err as Error).message);
    }
  }

  async execUpdate(): Promise<void> {
    logger.debug('[UpdateCommand.execUpdate]');

    const root = this.engine.root;
    if (!isInstalled(root)) {
      logger.error('[UpdateCommand.execUpdate]', `marvin is not installed at ${root}`);
      logger.info('self-update only works for release installs; run the installer first:');
      logger.info('  bash install.sh');
      return;
    }

    const current = readVersion(root);
    let release;
    try {
      release = await fetchLatestRelease();
    } catch (err) {
      logger.error('[UpdateCommand.execUpdate]', 'cannot reach GitHub:', (err as Error).message);
      return;
    }

    if (!isNewer(release.version, current)) {
      logger.info(`marvin is up to date: v${current}`);
      return;
    }

    if (!acquireUpdateLock(this.engine.work)) {
      logger.warn('[UpdateCommand.execUpdate]', 'another update is already in progress');
      return;
    }

    logger.info(`downloading ${release.tag}...`);
    try {
      await this.startApply(release);
      logger.info(`update to v${release.version} started; marvin will stop, install, and restart itself`);
    } catch (err) {
      releaseUpdateLock(this.engine.work);
      logger.error('[UpdateCommand.execUpdate]', 'update failed to start:', (err as Error).message);
    }
  }
}
