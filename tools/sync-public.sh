#!/usr/bin/env bash
# Syncs this repo's tracked tree into the public mirror (TGENTIC-clean).
#
# Method: git archive of HEAD, not rsync of the working tree — so only
# tracked files can ever be published, ignored secrets (.env, *-keys.json,
# *.pem) are excluded by construction, and .gitattributes export-ignore
# strips the private receipt preimages on top of that.
#
# Usage: tools/sync-public.sh [path-to-public-mirror]
set -euo pipefail

PRIVATE="$(cd "$(dirname "$0")/.." && pwd)"
PUBLIC="${1:-$PRIVATE-clean}"

[ -d "$PUBLIC/.git" ] || { echo "public mirror not found at: $PUBLIC" >&2; exit 1; }
cd "$PRIVATE"

if [ -n "$(git status --porcelain)" ]; then
  echo "uncommitted changes in the private repo — commit before mirroring" >&2
  exit 1
fi

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
git archive HEAD | tar -x -C "$TMP"

# --delete removes files no longer tracked upstream; the excludes keep
# the mirror's .git and regenerable build dirs untouched.
rsync -a --delete \
  --exclude '.git' \
  --exclude 'node_modules' \
  --exclude 'artifacts' \
  --exclude 'cache' \
  "$TMP/" "$PUBLIC/"

echo "synced $(git rev-parse --short HEAD) → $PUBLIC"
