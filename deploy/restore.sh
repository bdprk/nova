#!/usr/bin/env bash
# Restore a backup written by deploy/backup.sh into a data directory.
#
#   BACKUP_DIR=~/nova-backups TARGET=~/nova-restore \
#   NODE_BIN=~/.local/node24/bin/node bash deploy/restore.sh [STAMP]
#
# STAMP defaults to the newest auth-*.sqlite. The target must be empty unless
# RESTORE_FORCE=1: a restore is destructive by nature, and silently writing into
# a live data directory is the mistake this guard exists to prevent.
#
# This restores the identity database, every account shard database, each
# shard's state archive (workspace, skills, MCP, channel bindings, logs, vector
# index, policy) and the root channel tokens and policy.
set -euo pipefail

BACKUP_DIR="${BACKUP_DIR:-/var/backups/nova}"
TARGET="${TARGET:-${NOVA_DATA_DIR:-/var/lib/nova/data}}"
STAMP="${1:-}"
NODE_BIN="${NODE_BIN:-/opt/node24/bin/node}"

die() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

[ -d "$BACKUP_DIR" ] || die "backup directory not found: $BACKUP_DIR"
[ -x "$NODE_BIN" ] || die "node not found at $NODE_BIN (set NODE_BIN)"

if [ -z "$STAMP" ]; then
  latest="$(ls -1t "$BACKUP_DIR"/auth-*.sqlite 2>/dev/null | head -n 1 || true)"
  [ -n "$latest" ] || die "no auth-*.sqlite in $BACKUP_DIR"
  STAMP="$(basename "$latest" | sed 's/^auth-//; s/\.sqlite$//')"
fi

AUTH="$BACKUP_DIR/auth-$STAMP.sqlite"
ARCHIVE="$BACKUP_DIR/shards-$STAMP.tar.gz"
[ -f "$AUTH" ] || die "missing $AUTH"
[ -f "$ARCHIVE" ] || die "missing $ARCHIVE"

if [ -e "$TARGET" ] && [ -n "$(ls -A "$TARGET" 2>/dev/null || true)" ] && [ "${RESTORE_FORCE:-0}" != "1" ]; then
  die "refusing to restore into non-empty $TARGET; set RESTORE_FORCE=1 to replace it"
fi

mkdir -p "$TARGET"
chmod 700 "$TARGET"

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

tar xzf "$ARCHIVE" -C "$tmp"
shards_dir="$tmp/shards-$STAMP"
[ -d "$shards_dir" ] || die "archive does not contain shards-$STAMP/"

cp -a "$AUTH" "$TARGET/auth.sqlite"

restored=0
for db in "$shards_dir"/*.sqlite; do
  [ -e "$db" ] || continue
  id="$(basename "$db" .sqlite)"
  mkdir -p "$TARGET/users/$id"
  cp -a "$db" "$TARGET/users/$id/nova.sqlite"
  restored=$((restored + 1))
done

for state in "$shards_dir"/*-state.tar.gz; do
  [ -e "$state" ] || continue
  id="$(basename "$state" -state.tar.gz)"
  mkdir -p "$TARGET/users/$id"
  tar xzf "$state" -C "$TARGET/users/$id"
done

# The root archive holds the IM adapter tokens and the root policy, which are
# outside any single account shard.
root_dir="$tmp/root-$STAMP"
if [ -d "$root_dir" ]; then
  (cd "$root_dir" && tar cf - .) | (cd "$TARGET" && tar xf -)
fi

# A shard that had no workspace still needs the folder the file tools use.
for shard in "$TARGET"/users/*/; do
  [ -d "$shard" ] || continue
  mkdir -p "$shard/workspace"
done

# A restore that produces a file the database cannot open is worse than no
# restore. Check every copied database before declaring success.
for db in "$TARGET/auth.sqlite" "$TARGET"/users/*/nova.sqlite; do
  [ -f "$db" ] || continue
  "$NODE_BIN" -e '
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(process.argv[1], { readOnly: true });
    const row = db.prepare("PRAGMA integrity_check").get();
    db.close();
    if (row?.integrity_check !== "ok") process.exit(1);
  ' "$db" || die "integrity check failed for $db"
done

echo "Restored backup $STAMP into $TARGET"
echo "  auth:   $TARGET/auth.sqlite"
echo "  shards: $restored"
if [ -d "$TARGET/users" ]; then
  ls -1 "$TARGET/users" | sed 's/^/  user:   /'
fi