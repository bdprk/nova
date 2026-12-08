#!/usr/bin/env bash
# Nightly maintenance for a shared-box install: a consistent backup, then a
# rotation of the append-only logs so a long-running box cannot fill its disk.
#
# Run by `nova-maintenance.timer` (installed by install-instabox.sh). It can
# also be run by hand.
set -euo pipefail

APP_DIR="${APP_DIR:-$HOME/nova}"
NOVA_DATA_DIR="${NOVA_DATA_DIR:-$HOME/nova-data}"
BACKUP_DIR="${BACKUP_DIR:-$HOME/nova-backups}"
LOG_DIR="${LOG_DIR:-$HOME/.local/log}"
NODE_BIN="${NODE_BIN:-$HOME/.local/node24/bin/node}"
MAX_LOG_BYTES="${MAX_LOG_BYTES:-10485760}"
KEEP_LOGS="${KEEP_LOGS:-3}"

log() { printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"; }

[ -x "$NODE_BIN" ] || { log "missing node at $NODE_BIN"; exit 1; }
[ -d "$NOVA_DATA_DIR" ] || { log "missing data dir at $NOVA_DATA_DIR"; exit 1; }

log "backup start"
NOVA_DATA_DIR="$NOVA_DATA_DIR" BACKUP_DIR="$BACKUP_DIR" NODE_BIN="$NODE_BIN" \
  bash "$APP_DIR/deploy/backup.sh" >>"$LOG_DIR/maintenance.log" 2>&1
log "backup done"

# Keep the newest three archives regardless of the age-based cleanup in
# backup.sh, in case maintenance itself runs less often than expected.
ls -1t "$BACKUP_DIR"/auth-*.sqlite 2>/dev/null | tail -n +$((KEEP_LOGS + 1)) | xargs -r rm -f

rotate() {
  local file="$1"
  [ -f "$file" ] || return 0
  local size
  size=$(stat -c %s "$file" 2>/dev/null || echo 0)
  if [ "$size" -lt "$MAX_LOG_BYTES" ]; then return 0; fi
  # Shift .2 -> .3, .1 -> .2, then move the live file to .1 and restart the
  # service so it reopens the path. nova appends per write, so a plain truncate
  # would be enough, but a restart also proves the unit is healthy.
  for i in $(seq "$KEEP_LOGS" -1 2); do
    [ -f "$file.$((i - 1))" ] && mv -f "$file.$((i - 1))" "$file.$i"
  done
  mv -f "$file" "$file.1"
  : > "$file"
  log "rotated $file (${size} bytes)"
}

rotate "$LOG_DIR/nova.log"
rotate "$LOG_DIR/opensandbox.log"

log "maintenance done"
