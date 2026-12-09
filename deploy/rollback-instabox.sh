#!/usr/bin/env bash
# Roll back the shared-box install to the release the last deploy preserved.
#
#   bash deploy/rollback-instabox.sh
#
# The upgrade path moves the live app directory to `<APP_DIR>.prev` before
# unpacking a new release. This script stops the unit, moves the failed release
# aside, puts the previous one back, and waits for the health endpoint.
#
# It rolls back code only. If the release being removed migrated the database,
# restore the matching backup into an empty data directory with
# deploy/restore.sh, then swap it in while the service is stopped.
set -euo pipefail

APP_DIR="${APP_DIR:-$HOME/nova}"
PREV_DIR="${PREV_DIR:-${APP_DIR}.prev}"
SERVICE_NAME="${SERVICE_NAME:-nova}"
NOVA_PORT="${NOVA_PORT:-4317}"

log() { printf '\n==> %s\n' "$*"; }
die() { printf '\nERROR: %s\n' "$*" >&2; exit 1; }

[ -d "$PREV_DIR" ] || die "no previous release at $PREV_DIR"
[ -f "$PREV_DIR/package.json" ] || die "$PREV_DIR does not look like a nova release"
command -v systemctl >/dev/null || die "needs systemd (user units)"

log "Stopping ${SERVICE_NAME}"
systemctl --user stop "${SERVICE_NAME}" >/dev/null 2>&1 || true

failed="${APP_DIR}.failed-$(date +%Y%m%d-%H%M%S)"
if [ -d "$APP_DIR" ]; then
  mv "$APP_DIR" "$failed"
  log "Kept the replaced release at $failed"
fi
mv "$PREV_DIR" "$APP_DIR"
log "Restored $(cat "$APP_DIR/.release" 2>/dev/null || echo 'previous release')"

systemctl --user daemon-reload
systemctl --user restart "${SERVICE_NAME}"

log "Health"
health_ok=""
for _ in $(seq 1 40); do
  if health_ok=$(curl -fsS --max-time 3 "http://127.0.0.1:${NOVA_PORT}/api/health" 2>/dev/null); then
    break
  fi
  if ! systemctl --user is-active --quiet "${SERVICE_NAME}"; then
    break
  fi
  sleep 1
done

if [ -z "$health_ok" ]; then
  echo
  echo "Health failed; last lines of the service log:"
  journalctl --user -u "${SERVICE_NAME}" -n 40 --no-pager || true
  exit 1
fi
echo "$health_ok"
log "Done"
echo "App:    ${APP_DIR}"
echo "Failed: ${failed}"