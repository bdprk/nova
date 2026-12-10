#!/usr/bin/env bash
# Refresh the Node backend bundled inside desktop/resources/app.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APP="$ROOT/desktop/resources/app"

rm -rf "$APP"
mkdir -p "$APP"
cp "$ROOT/package.json" "$ROOT/package-lock.json" "$ROOT/tsconfig.json" "$APP/"
cp -r "$ROOT/src" "$ROOT/scripts" "$ROOT/web" "$APP/"

# The lockfile's production closure, not a hand-picked subset: pi-ai loads
# provider SDKs lazily, so missing them is only discovered on the first turn.
node "$ROOT/desktop/copy-prod-modules.mjs" "$APP"

echo "refreshed $APP"
echo "now run: cd desktop && go tool mygo build"
