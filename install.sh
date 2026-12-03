#!/usr/bin/env bash
#
# install.sh - Install Marvin application.
#
# Usage: curl -fsSL https://github.com/<owner>/<repo>/releases/download/vX.Y.Z/install.sh | bash
#

set -euo pipefail

# ── Configuration ──────────────────────────────────────────────────────────
GITHUB_OWNER="raduionita"
GITHUB_REPO="project-marvin"
INSTALL_DIR="$HOME/.local/share/marvin"
WRAPPER_PATH="$HOME/.local/bin/marvin"
MARVIN_DIR="$HOME/.marvin"

# ── Helpers ────────────────────────────────────────────────────────────────
info()  { echo "[INF] $*"; }
warn()  { echo "[WRN] $*" >&2; }
error() { echo "[ERR] $*" >&2; exit 1; }

# ── Step 1: Check prerequisites ────────────────────────────────────────────
info "Checking prerequisites..."

if command -v curl &>/dev/null; then
  CURLORWGET="curl"
  info "Using curl"
elif command -v wget &>/dev/null; then
  CURLORWGET="wget"
  info "Using wget"
else
  error "Neither curl nor wget found. Install one and retry."
fi

if command -v bun &>/dev/null; then
  info "Bun found: $(bun --version)"
else
  info "Bun not found. Installing Bun..."
  if ! command -v curl &>/dev/null; then
    error "curl required to install Bun"
  fi
  curl -fsSL https://bun.sh/install | bash 2>&1
  BUN_INSTALL="${HOME}/.bun"
  export PATH="$BUN_INSTALL/bin:$PATH"
  export BUN_INSTALL
  for rcfile in "$HOME/.bashrc" "$HOME/.zshrc"; do
    if [ -f "$rcfile" ] && ! grep -q 'BUN_INSTALL' "$rcfile" 2>/dev/null; then
      echo '' >> "$rcfile"
      echo 'export BUN_INSTALL="${HOME}/.bun"' >> "$rcfile"
      echo 'export PATH="$BUN_INSTALL/bin:$PATH"' >> "$rcfile"
    fi
  done
  info "Bun installed. Add 'export BUN_INSTALL=\${HOME}/.bun' and 'export PATH=\$BUN_INSTALL/bin:\$PATH' to your shell profile, then restart your shell."
  info "Retrying bun check..."
  if ! command -v bun &>/dev/null; then
    error "Bun installation failed. Install it manually: https://bun.sh"
  fi
  info "Bun found: $(bun --version)"
fi

# ── Step 2: Download latest release ────────────────────────────────────────
info "Fetching latest release from GitHub..."

RELEASE_URL="https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/releases/latest"
RELEASE_JSON=$(curl -fsSL "$RELEASE_URL" 2>/dev/null || echo "")

if [ -n "$RELEASE_JSON" ] && echo "$RELEASE_JSON" | grep -q '"tarball_url"'; then
  LATEST_TAG=$(echo "$RELEASE_JSON" | grep '"tag_name"' | head -1 | sed 's/.*"tag_name": "\(.*\)".*/\1/')
  info "  Release source: $RELEASE_URL"
  info "  Latest release: $LATEST_TAG"

  ARCHIVE_NAME="marvin-${LATEST_TAG#v}.tar.gz"
  ASSET_URL=$(echo "$RELEASE_JSON" \
    | grep -o '"browser_download_url"[[:space:]]*:[[:space:]]*"[^"]*"' \
    | sed 's/.*"\(https[^"]*\)".*/\1/' \
    | grep -F "/${ARCHIVE_NAME}" \
    | head -1 || true)

  if [ -n "$ASSET_URL" ]; then
    TARBALL_URL="$ASSET_URL"
    info "  Using release archive: $ARCHIVE_NAME"
  else
    # https://api.github.com/repos/{owner}/{repo}/tarball/{tag}
    TARBALL_URL=$(echo "$RELEASE_JSON" | grep '"tarball_url"' | head -1 | sed 's/.*"tarball_url": "\(.*\)".*/\1/')
    info "  Release archive missing, falling back to the source tarball"
  fi

  info "  Downloading $TARBALL_URL..."
  TMPFILE=$(mktemp /tmp/marvin-XXXXXXX.tar.gz)
  if [ "$CURLORWGET" = "curl" ]; then
    info "  curl -fsSL $TARBALL_URL -o $TMPFILE"
    curl -fsSL "$TARBALL_URL" -o "$TMPFILE"
  else
    info "  wget -q $TARBALL_URL -O $TMPFILE"
    wget -q "$TARBALL_URL" -O "$TMPFILE"
  fi

  info "  Extracting archive..."
  rm -rf "$INSTALL_DIR"
  mkdir -p "$INSTALL_DIR"
  tar -xzf "$TMPFILE" -C "$INSTALL_DIR" --strip-components=1
  rm -f "$TMPFILE"
  info "  Archive extracted to $INSTALL_DIR"
else
  error "No release found. This script requires a published release."
fi

# ── Step 3: Install dependencies ───────────────────────────────────────────
info "Installing dependencies..."
cd "$INSTALL_DIR"
if [ -f "bun.lock" ] || [ -f "bun.lockb" ]; then
  bun install --frozen-lockfile 2>&1
else
  bun install 2>&1
fi
info "  Dependencies installed."

# ── Step 4: Ensure Chromium is available ────────────────────────────────────
# Marvin drives a locally installed Chromium/Chrome through puppeteer-core and
# puppeteer-extra's stealth plugin. Nothing is vendored: the installer uses an
# existing browser or does a best-effort OS package install.

find_chrome() {
  for candidate in google-chrome google-chrome-stable chromium chromium-browser chrome; do
    if command -v "$candidate" &>/dev/null; then
      command -v "$candidate"
      return 0
    fi
  done
  for candidate in \
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
    "/Applications/Chromium.app/Contents/MacOS/Chromium"; do
    if [ -x "$candidate" ]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done
  return 1
}

# non-interactive sudo only: install.sh is commonly piped from curl, so it must
# never block waiting for a password prompt
run_as_root() {
  if [ "$(id -u)" -eq 0 ]; then
    "$@"
    return $?
  fi
  if command -v sudo &>/dev/null && sudo -n true &>/dev/null; then
    sudo -n "$@"
    return $?
  fi
  return 1
}

install_chromium() {
  case "$(uname -s)" in
    Darwin)
      if ! command -v brew &>/dev/null; then
        warn "  Homebrew not found; install Chromium with: brew install --cask chromium"
        return 1
      fi
      brew install --cask chromium 2>&1
      ;;
    Linux)
      if command -v apt-get &>/dev/null; then
        if ! run_as_root apt-get update 2>&1; then
          warn "  apt-get update failed (passwordless sudo may be unavailable)"
          return 1
        fi
        if run_as_root apt-get install -y chromium 2>&1; then
          return 0
        fi
        warn "  chromium package unavailable; trying chromium-browser"
        run_as_root apt-get install -y chromium-browser 2>&1
      elif command -v dnf &>/dev/null; then
        run_as_root dnf install -y chromium 2>&1
      elif command -v yum &>/dev/null; then
        run_as_root yum install -y chromium 2>&1
      elif command -v pacman &>/dev/null; then
        run_as_root pacman -Sy --noconfirm chromium 2>&1
      elif command -v apk &>/dev/null; then
        run_as_root apk add --no-cache chromium 2>&1
      else
        warn "  No supported package manager found; install Chromium manually"
        return 1
      fi
      ;;
    *)
      warn "  Unsupported OS for automatic Chromium install: $(uname -s)"
      return 1
      ;;
  esac
}

if CHROME_PATH_FOUND="$(find_chrome)"; then
  info "  Using existing browser: $CHROME_PATH_FOUND"
elif install_chromium && CHROME_PATH_FOUND="$(find_chrome)"; then
  info "  Chromium installed: $CHROME_PATH_FOUND"
else
  warn "  Chromium/Chrome not found; web tools stay disabled until one is installed."
  warn "  Install Chromium/Chrome and set CHROME_PATH if it is not detected automatically."
fi

# ── Step 5: Create shell wrapper ────────────────────────────────────────────
# Everything stays local to the user: ~/.local/bin/marvin -> bun src/marvin.ts
# (no /usr/local/bin, so install.sh never needs sudo)
# The wrapper must embed bun's absolute path: systemd runs it with a minimal PATH

BUN_PATH="$(command -v bun 2>/dev/null || true)"
if [ -z "$BUN_PATH" ]; then
  BUN_PATH="$HOME/.bun/bin/bun"
fi
if [ ! -x "$BUN_PATH" ]; then
  error "  bun not found (looked at $BUN_PATH). Install it first: https://bun.sh"
  exit 1
fi

WRAPPER="#!/bin/sh
exec \"$BUN_PATH\" \"$INSTALL_DIR/src/marvin.ts\" \"\$@\""

install_wrapper() {
  local target="$1"
  mkdir -p "$(dirname "$target")"
  rm -f "$target"
  if ! printf '%s\n' "$WRAPPER" > "$target"; then
    return 1
  fi
  chmod +x "$target"
}

if install_wrapper "$WRAPPER_PATH"; then
  info "  Created at $WRAPPER_PATH"
else
  error "  Could not write to $WRAPPER_PATH. Check permissions."
fi
info "  Wrapper created."

# ── Step 6: Ensure workspace directories ───────────────────────────────────
info "Ensuring workspace directories..."
mkdir -p "$MARVIN_DIR"
mkdir -p "$MARVIN_DIR/agents"
info "  Workspace directory: $MARVIN_DIR"
info "  Agents directory:    $MARVIN_DIR/agents"

# ── Step 7: Run 'marvin install' to create config & MARVIN.md ──────────────
info "Running [marvin install] to initialise workspace files..."
if "$WRAPPER_PATH" install 2>&1; then
  info "  Workspace files created."
else
  warn "  [marvin install] failed - you can re-run it manually."
fi

# ── Done ───────────────────────────────────────────────────────────────────
echo ""
info "Marvin installed successfully!"
info "  Install directory:   $INSTALL_DIR"
info "  Executable path:     $WRAPPER_PATH"
info "  Workspace directory: $MARVIN_DIR"
echo ""
info "Next steps:"
info "  1. Configure ~/.marvin/marvin.json with your models and channels"
info "  2. Run: marvin serve"
echo ""
