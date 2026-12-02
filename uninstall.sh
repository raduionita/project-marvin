#!/usr/bin/env bash
#
# uninstall.sh - Remove Marvin application (including bundled Obscura).
#
# Usage: bash uninstall.sh [--keep-config]
#
# Options:
#   --keep-config   Keep ~/.marvin (your config and agents) instead of removing it.

set -euo pipefail

# ── Configuration ────────────────────────────────────────────────────────────
INSTALL_DIR="$HOME/.local/share/marvin"
WRAPPER_PATH="$HOME/.local/bin/marvin"
LEGACY_SYMLINK="/usr/local/bin/marvin"
MARVIN_DIR="$HOME/.marvin"

# ── Helpers ──────────────────────────────────────────────────────────────────
info()  { echo "$*"; }
warn()  { echo "WARNING: $*" >&2; }
error() { echo "ERROR: $*" >&2; exit 1; }

remove_path() {
  local path="$1" label="$2"
  if [ -L "$path" ] || [ -f "$path" ]; then
    if rm -f "$path"; then
      info "  Removed $label: $path"
      return 0
    fi
    warn "  Could not remove $path"
    return 1
  elif [ -e "$path" ]; then
    warn "  $path exists but is not a regular file. Skipping."
    return 1
  fi
  info "  $path not found (already removed)."
  return 0
}

# ── Parse arguments ──────────────────────────────────────────────────────────
KEEP_CONFIG=false
for arg in "$@"; do
  case "$arg" in
    --keep-config) KEEP_CONFIG=true ;;
    *) error "Unknown argument: $arg" ;;
  esac
done

# ── Step 1: Remove the shell wrapper ─────────────────────────────────────────
info "Removing wrapper at $WRAPPER_PATH..."
remove_path "$WRAPPER_PATH" "wrapper" || true

# Older installs used /usr/local/bin/marvin; only remove it when it points at
# a Marvin installation, never an unrelated user file.
info "Checking legacy wrapper at $LEGACY_SYMLINK..."
if [ -L "$LEGACY_SYMLINK" ] && readlink "$LEGACY_SYMLINK" | grep -q 'marvin'; then
  if ! remove_path "$LEGACY_SYMLINK" "legacy wrapper"; then
    warn "  Remove it manually with: sudo rm -f $LEGACY_SYMLINK"
  fi
else
  info "  Legacy wrapper not found (already removed)."
fi

# ── Step 2: Remove the installed application directory ────────────────────────
# This also removes the bundled Obscura binaries in vendor/obscura.
info "Removing install directory $INSTALL_DIR..."

if [ -d "$INSTALL_DIR" ]; then
  if rm -rf "$INSTALL_DIR"; then
    info "  Install directory removed (including vendor/obscura)."
  else
    warn "  Could not remove $INSTALL_DIR"
  fi
else
  info "  Install directory not found (already removed)."
fi

# ── Step 3: Remove (or keep) workspace directory ─────────────────────────────
info "Handling workspace directory $MARVIN_DIR..."

if [ -d "$MARVIN_DIR" ]; then
  if [ "$KEEP_CONFIG" = true ]; then
    info "  Keeping $MARVIN_DIR (--keep-config)."
  else
    if rm -rf "$MARVIN_DIR"; then
      info "  Workspace directory removed."
    else
      warn "  Could not remove $MARVIN_DIR"
    fi
  fi
else
  info "  Workspace directory not found (already removed)."
fi

# ── Done ─────────────────────────────────────────────────────────────────────
echo ""
info "Marvin uninstalled successfully!"
echo ""
echo "  Removed: $WRAPPER_PATH (wrapper)"
echo "  Removed: $INSTALL_DIR (app + bundled Obscura)"
if [ "$KEEP_CONFIG" = false ]; then
  echo "  Removed: $MARVIN_DIR (workspace)"
else
  echo "  Kept:    $MARVIN_DIR (workspace)"
fi
echo ""
echo "Optional: remove Bun from your shell profile."
echo "  1. Remove these lines from ~/.bashrc and ~/.zshrc:"
echo "       export BUN_INSTALL=\"\${HOME}/.bun\""
echo "       export PATH=\"\$BUN_INSTALL/bin:\$PATH\""
echo "  2. Run: source ~/.bashrc  (or ~/.zshrc)"
echo ""
