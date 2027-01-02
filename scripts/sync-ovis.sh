#!/usr/bin/env bash
set -euo pipefail

# Sync MIT-licensed parser packages (packages/agents and packages/wire) from ovis-sh/ovis
# Usage:
#   ./scripts/sync-ovis.sh [commit_sha]
#
# Environment overrides:
#   OVIS_REPO    Git URL to clone/fetch from (default: https://github.com/ovis-sh/ovis.git)
#   OVIS_SRC_DIR Optional pre-cloned local ovis checkout to copy from instead of cloning

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
UPSTREAM_JSON="$ROOT_DIR/vendor/ovis/UPSTREAM.json"
DEFAULT_SHA="1279add19d92857d40003049f5739caebbcd5283"
OVIS_REPO="${OVIS_REPO:-https://github.com/ovis-sh/ovis.git}"

if [[ -n "${1:-}" ]]; then
  PINNED_SHA="$1"
elif [[ -f "$UPSTREAM_JSON" ]]; then
  PINNED_SHA="$(sed -nE 's/.*"commit"[[:space:]]*:[[:space:]]*"([^"]+)".*/\1/p' "$UPSTREAM_JSON" | head -n 1)"
  PINNED_SHA="${PINNED_SHA:-$DEFAULT_SHA}"
else
  PINNED_SHA="$DEFAULT_SHA"
fi

TMP_BASE="${TMPDIR:-/tmp}"
mkdir -p "$TMP_BASE"
CLEANUP_DIR=""

if [[ -n "${OVIS_SRC_DIR:-}" ]]; then
  SRC_DIR="$OVIS_SRC_DIR"
  RESOLVED_SHA="$(git -C "$SRC_DIR" rev-parse HEAD 2>/dev/null || echo "$PINNED_SHA")"
else
  CLEANUP_DIR="$(mktemp -d "$TMP_BASE/ovis-sync.XXXXXX")"
  trap 'rm -rf "$CLEANUP_DIR"' EXIT
  SRC_DIR="$CLEANUP_DIR/ovis"
  echo "Fetching ovis-sh/ovis @ $PINNED_SHA..."
  git init -q "$SRC_DIR"
  git -C "$SRC_DIR" remote add origin "$OVIS_REPO"
  git -C "$SRC_DIR" fetch -q --depth 1 origin "$PINNED_SHA"
  git -C "$SRC_DIR" checkout -q FETCH_HEAD
  RESOLVED_SHA="$(git -C "$SRC_DIR" rev-parse HEAD)"
fi

DEST_DIR="$ROOT_DIR/vendor/ovis"
rm -rf "$DEST_DIR/packages"
mkdir -p "$DEST_DIR/packages/agents" "$DEST_DIR/packages/wire"

sync_pkg() {
  local pkg="$1"
  rsync -a --delete \
    --exclude='recordings/' \
    --exclude='*.test.ts' \
    --exclude='*.property.test.ts' \
    --exclude='*.fixture.*' \
    --exclude='tsconfig*.json' \
    "$SRC_DIR/packages/$pkg/" \
    "$DEST_DIR/packages/$pkg/"
}

sync_pkg "agents"
sync_pkg "wire"

cp "$SRC_DIR/LICENSE" "$DEST_DIR/LICENSE"

SYNCED_AT="$(date -u +"%Y-%m-%dT%H:%M:%SZ")"
cat <<JSON > "$UPSTREAM_JSON"
{
  "repository": "https://github.com/ovis-sh/ovis",
  "license": "MIT",
  "commit": "$RESOLVED_SHA",
  "paths": [
    "packages/agents",
    "packages/wire"
  ],
  "excluded": [
    "recordings/",
    "*.test.ts",
    "*.property.test.ts",
    "*.fixture.*",
    "tsconfig*.json"
  ],
  "syncedAt": "$SYNCED_AT"
}
JSON

echo "Synced ovis-sh/ovis ($RESOLVED_SHA) -> vendor/ovis/packages/{agents,wire}"
