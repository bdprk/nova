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

# Everything an account cannot be rebuilt without. The database rows are only
# half the state: skills, MCP servers, channel bindings, the policy file and the
# vector index all live beside it on disk. Credentials inside those files are
# already covered by the "backups are private" note in the README.
SHARD_PATHS=(workspace skills skills-drafts mcp channels logs policy.json memory-vectors.sqlite)

mkdir -p "$DEST/shards-$STAMP"

if [ -f "$DATA_DIR/auth.sqlite" ]; then
  snapshot "$DATA_DIR/auth.sqlite" "$DEST/auth-$STAMP.sqlite"
fi

# Token and app secrets for the IM adapters live here, next to the shards.
if [ -f "$DATA_DIR/channels/channels.json" ]; then
  mkdir -p "$DEST/root-$STAMP/channels"
  cp -a "$DATA_DIR/channels/channels.json" "$DEST/root-$STAMP/channels/channels.json"
fi
if [ -f "$DATA_DIR/policy.json" ]; then
  mkdir -p "$DEST/root-$STAMP"
  cp -a "$DATA_DIR/policy.json" "$DEST/root-$STAMP/policy.json"
fi

for shard in "$DATA_DIR"/users/*/; do
  [ -d "$shard" ] || continue
  id="$(basename "$shard")"
  if [ -f "$shard/nova.sqlite" ]; then
    snapshot "$shard/nova.sqlite" "$DEST/shards-$STAMP/$id.sqlite"
  fi
  present=()
  for sub in "${SHARD_PATHS[@]}"; do
    [ -e "$shard/$sub" ] && present+=("$sub")
  done
  if [ "${#present[@]}" -gt 0 ]; then
    tar czf "$DEST/shards-$STAMP/$id-state.tar.gz" -C "$shard" "${present[@]}"
  fi
done

if [ -d "$DEST/root-$STAMP" ]; then
  tar czf "$DEST/shards-$STAMP.tar.gz" -C "$DEST" "shards-$STAMP" "root-$STAMP"
  rm -rf "$DEST/root-$STAMP"
else
  tar czf "$DEST/shards-$STAMP.tar.gz" -C "$DEST" "shards-$STAMP"
fi
rm -rf "$DEST/shards-$STAMP"

# Keep the newest 14 identity snapshots and 14 shard archives.
#
# With fewer than 15 files the glob does not match, `ls` exits non-zero, and
# under `pipefail` that would fail a backup that actually succeeded. The
# cleanup is best-effort, so its status must not decide the script's.
ls -1t "$DEST"/auth-*.sqlite 2>/dev/null | tail -n +15 | xargs -r rm -f || true
ls -1t "$DEST"/shards-*.tar.gz 2>/dev/null | tail -n +15 | xargs -r rm -f || true

echo "Backup written to $DEST"
ls -lh "$DEST" | tail -n 5
