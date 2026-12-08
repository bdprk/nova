#!/usr/bin/env bash
# Refresh the Node backend bundled inside desktop/resources/app.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APP="$ROOT/desktop/resources/app"

rm -rf "$APP"
mkdir -p "$APP/node_modules"
cp "$ROOT/package.json" "$ROOT/package-lock.json" "$ROOT/tsconfig.json" "$APP/"
cp -r "$ROOT/src" "$ROOT/scripts" "$ROOT/web" "$APP/"
cp -r "$ROOT/node_modules/@earendil-works" "$APP/node_modules/"
cp -r "$ROOT/node_modules/tsx" "$APP/node_modules/"
cp -r "$ROOT/node_modules/esbuild" "$APP/node_modules/"
cp -r "$ROOT/node_modules/@esbuild" "$APP/node_modules/"

echo "refreshed $APP"
echo "now run: cd desktop && go tool mygo build"
