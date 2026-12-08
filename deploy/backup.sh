#!/usr/bin/env bash
# Consistent online backup of nova's SQLite database and workspace.
# Run as root: bash /opt/nova/deploy/backup.sh
set -euo pipefail

DATA_DIR="${NOVA_DATA_DIR:-/var/lib/nova/data}"
WORKSPACE="${NOVA_WORKSPACE:-/var/lib/nova/workspace}"
DEST="${BACKUP_DIR:-/var/backups/nova}"
STAMP="$(date +%Y%m%d-%H%M%S)"
NODE_BIN="${NODE_BIN:-/opt/node24/bin/node}"

mkdir -p "$DEST"

if [ -f "$DATA_DIR/nova.sqlite" ]; then
  "$NODE_BIN" -e '
    const { DatabaseSync } = require("node:sqlite");
    const source = process.argv[1];
    const target = process.argv[2];
    const db = new DatabaseSync(source, { readOnly: true });
    const quote = String.fromCharCode(39);
    db.exec("VACUUM INTO " + quote + String(target).replaceAll(quote, quote + quote) + quote);
    db.close();
  ' "$DATA_DIR/nova.sqlite" "$DEST/nova-$STAMP.sqlite"
fi

if [ -d "$WORKSPACE" ]; then
  tar czf "$DEST/workspace-$STAMP.tar.gz" -C "$(dirname "$WORKSPACE")" "$(basename "$WORKSPACE")"
fi

# Keep the newest 14 SQLite copies and 14 workspace archives.
ls -1t "$DEST"/nova-*.sqlite 2>/dev/null | tail -n +15 | xargs -r rm -f
ls -1t "$DEST"/workspace-*.tar.gz 2>/dev/null | tail -n +15 | xargs -r rm -f

echo "Backup written to $DEST"
ls -lh "$DEST" | tail -n 5