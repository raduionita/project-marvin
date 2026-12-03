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
  # release archives omit vendor/ (Obscura is downloaded below), so keep the
  # existing browser binaries if the download below cannot replace them
  VENDOR_BACKUP=""
  if [ -d "$INSTALL_DIR/vendor" ]; then
    VENDOR_BACKUP=$(mktemp -d /tmp/marvin-vendor-XXXXXXX)
    if ! cp -a "$INSTALL_DIR/vendor/." "$VENDOR_BACKUP/"; then
      warn "  Could not back up $INSTALL_DIR/vendor; continuing without it"
      rm -rf "$VENDOR_BACKUP"
      VENDOR_BACKUP=""
    fi
  fi

  rm -rf "$INSTALL_DIR"
  mkdir -p "$INSTALL_DIR"
  tar -xzf "$TMPFILE" -C "$INSTALL_DIR" --strip-components=1
  rm -f "$TMPFILE"

  if [ -n "$VENDOR_BACKUP" ]; then
    if [ ! -d "$INSTALL_DIR/vendor" ]; then
      mkdir -p "$INSTALL_DIR/vendor"
      if ! cp -a "$VENDOR_BACKUP/." "$INSTALL_DIR/vendor/"; then
        warn "  Could not restore the previous vendor/ directory"
      fi
    fi
    rm -rf "$VENDOR_BACKUP"
  fi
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

# ── Step 4: Install Obscura (primary browser) ───────────────────────────────
# Obscura is a small Rust headless browser with a CDP endpoint, so Puppeteer
# can drive it like Chrome. It is vendored under $INSTALL_DIR so uninstall.sh
# removes it together with the app. If the download fails we keep going and
# let BrowserSystem fall back to a locally installed Chrome.
OBSCURA_VERSION="${OBSCURA_VERSION:-0.2.6}"
OBSCURA_VERSION="${OBSCURA_VERSION#v}"
OBSCURA_VENDOR_DIR="$INSTALL_DIR/vendor/obscura"

# Pinned SHA256 of the v0.2.6 -stealth archives. Obscura is resolved only from
# $OBSCURA_VENDOR_DIR, so verifying the archive guarantees the stealth build
# (the -stealth filename alone is not proof once the file is on disk).
obscura_checksum() {
  local arch="$1" os="$2" version="$3"
  [ "$version" = "0.2.6" ] || return 1
  case "${arch}-${os}" in
    aarch64-linux)  printf '%s\n' '403b4c8e3bcf777748a870fbb32c9281e997a6c30c5f8377c17305287fc3811f' ;;
    aarch64-macos)  printf '%s\n' '01a29bb9eb3a7eda89c036db187bbdd9a01b76d3d8e4860117c00fc881ac40bf' ;;
    x86_64-linux)   printf '%s\n' 'ac8057374ec1b5cabb78ea2d08b2ed890d21d156a42b1ac23357fd049edc08c5' ;;
    x86_64-macos)   printf '%s\n' '23ececed3162e337f4cce97eb3c69611b253fc32f383753bee40f817a1220953' ;;
    *) return 1 ;;
  esac
}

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

install_obscura() {
  local os arch url tmpfile actual expected glibc

  if ! printf '%s' "$OBSCURA_VERSION" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$'; then
    warn "  Invalid OBSCURA_VERSION (expected X.Y.Z): $OBSCURA_VERSION"
    return 1
  fi

  case "$(uname -s)" in
    Darwin) os="macos" ;;
    Linux)  os="linux" ;;
    *)      warn "  Unsupported OS for Obscura: $(uname -s)"; return 1 ;;
  esac

  case "$(uname -m)" in
    arm64|aarch64) arch="aarch64" ;;
    x86_64|amd64)  arch="x86_64" ;;
    *)             warn "  Unsupported architecture for Obscura: $(uname -m)"; return 1 ;;
  esac

  # obscura needs glibc >= 2.35 on linux; fail before downloading ~70 MB
  if [ "$os" = "linux" ]; then
    glibc="$(getconf GNU_LIBC_VERSION 2>/dev/null | awk '{print $2}' || true)"
    if [ -z "$glibc" ]; then
      glibc="$(ldd --version 2>/dev/null | head -n1 | grep -oE '[0-9]+\.[0-9]+$' || true)"
    fi
    if [ -z "$glibc" ]; then
      warn "  Could not detect glibc; Obscura needs glibc >= 2.35"
      return 1
    fi
    if ! awk -v have="$glibc" 'BEGIN { exit !(have >= 2.35) }'; then
      warn "  Obscura needs glibc >= 2.35 (found $glibc)"
      return 1
    fi
  fi

  url="https://github.com/h4ckf0r0day/obscura/releases/download/v${OBSCURA_VERSION}/obscura-${arch}-${os}-stealth.tar.gz"
  info "  Downloading Obscura v${OBSCURA_VERSION} (${arch}-${os}, stealth)..."

  # verify by default; OBSCURA_SHA256 is only an escape hatch for a new build
  expected="${OBSCURA_SHA256:-$(obscura_checksum "$arch" "$os" "$OBSCURA_VERSION" || true)}"
  if [ -z "$expected" ]; then
    warn "  No known SHA256 for ${arch}-${os} v${OBSCURA_VERSION}; set OBSCURA_SHA256 or use Chrome"
    return 1
  fi

  mkdir -p "$OBSCURA_VENDOR_DIR" || return 1
  tmpfile="$(mktemp "${TMPDIR:-/tmp}/obscura-XXXXXX")" || return 1

  if [ "$CURLORWGET" = "curl" ]; then
    curl -fsSL "$url" -o "$tmpfile" || { warn "  Obscura download failed: $url"; rm -f "$tmpfile"; return 1; }
  else
    wget -q "$url" -O "$tmpfile" || { warn "  Obscura download failed: $url"; rm -f "$tmpfile"; return 1; }
  fi

  if command -v sha256sum &>/dev/null; then
    actual="$(sha256sum "$tmpfile" | awk '{print $1}')"
  elif command -v shasum &>/dev/null; then
    actual="$(shasum -a 256 "$tmpfile" | awk '{print $1}')"
  else
    warn "  Cannot verify checksum (sha256sum/shasum missing); refusing to install Obscura"
    rm -f "$tmpfile"
    return 1
  fi
  if [ "$actual" != "$expected" ]; then
    warn "  Obscura checksum mismatch (expected $expected, got $actual)"
    rm -f "$tmpfile"
    return 1
  fi

  tar -xzf "$tmpfile" -C "$OBSCURA_VENDOR_DIR" || { warn "  Obscura archive extraction failed"; rm -f "$tmpfile"; return 1; }
  rm -f "$tmpfile"

  for bin in obscura obscura-worker; do
    if [ ! -f "$OBSCURA_VENDOR_DIR/$bin" ]; then
      warn "  Obscura archive is missing $bin"
      return 1
    fi
    chmod +x "$OBSCURA_VENDOR_DIR/$bin" || { warn "  Could not make $bin executable"; return 1; }
  done

  # macOS marks downloaded binaries as quarantined
  if [ "$os" = "macos" ]; then
    xattr -d com.apple.quarantine "$OBSCURA_VENDOR_DIR/obscura" 2>/dev/null || true
    xattr -d com.apple.quarantine "$OBSCURA_VENDOR_DIR/obscura-worker" 2>/dev/null || true
  fi

  "$OBSCURA_VENDOR_DIR/obscura" --version >/dev/null 2>&1 || {
    warn "  Obscura binary failed its smoke test"
    return 1
  }

  return 0
}

info "Installing Obscura v${OBSCURA_VERSION}..."
if install_obscura; then
  info "  Obscura installed at $OBSCURA_VENDOR_DIR"
else
  rm -rf "$OBSCURA_VENDOR_DIR"
  if CHROME_PATH_FOUND="$(find_chrome)"; then
    warn "  Obscura unavailable; Chrome found at $CHROME_PATH_FOUND (browser will run without stealth)."
  else
    warn "  Obscura unavailable and no Chrome fallback found; web tools will be disabled."
  fi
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
