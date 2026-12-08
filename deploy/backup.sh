#!/usr/bin/env bash
# Consistent online backup of nova's identity database and every account shard.
# Run as root: bash /opt/nova/deploy/backup.sh
set -euo pipefail

DATA_DIR="${NOVA_DATA_DIR:-/var/lib/nova/data}"
DEST="${BACKUP_DIR:-/var/backups/nova}"
STAMP="$(date +%Y%m%d-%H%M%S)"
NODE_BIN="${NODE_BIN:-/opt/node24/bin/node}"

mkdir -p "$DEST"

# Copy each SQLite file with VACUUM INTO so a live WAL is folded into one file.
snapshot() {
  "$NODE_BIN" -e '
    const { DatabaseSync } = require("node:sqlite");
    const source = process.argv[1];
    const target = process.argv[2];
    const db = new DatabaseSync(source, { readOnly: true });
    const quote = String.fromCharCode(39);
    db.exec("VACUUM INTO " + quote + String(target).replaceAll(quote, quote + quote) + quote);
    db.close();
  ' "$1" "$2"
}

mkdir -p "$DEST/shards-$STAMP"

if [ -f "$DATA_DIR/auth.sqlite" ]; then
  snapshot "$DATA_DIR/auth.sqlite" "$DEST/auth-$STAMP.sqlite"
fi

for shard in "$DATA_DIR"/users/*/; do
  [ -d "$shard" ] || continue
  id="$(basename "$shard")"
  if [ -f "$shard/nova.sqlite" ]; then
    snapshot "$shard/nova.sqlite" "$DEST/shards-$STAMP/$id.sqlite"
  fi
  if [ -d "$shard/workspace" ]; then
    tar czf "$DEST/shards-$STAMP/$id-workspace.tar.gz" -C "$shard" workspace
  fi
done

tar czf "$DEST/shards-$STAMP.tar.gz" -C "$DEST" "shards-$STAMP"
rm -rf "$DEST/shards-$STAMP"

# Keep the newest 14 identity snapshots and 14 shard archives.
ls -1t "$DEST"/auth-*.sqlite 2>/dev/null | tail -n +15 | xargs -r rm -f
ls -1t "$DEST"/shards-*.tar.gz 2>/dev/null | tail -n +15 | xargs -r rm -f

echo "Backup written to $DEST"
ls -lh "$DEST" | tail -n 5
