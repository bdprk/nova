#!/usr/bin/env bash
# Deploy this checkout onto a box that is already running other services.
#
# Unlike deploy/upload.sh, this does not assume root@<ip> with ports 80/443
# free, and it does not touch nginx. It installs a self-contained Nova under
# the box user's home, on its own port, bound to 127.0.0.1, and run by a
# user-scoped systemd instance. Every path is configurable so it can sit
# beside the box's existing servers.
set -euo pipefail

APP_DIR="${APP_DIR:-$HOME/nova}"
NODE_DIR="${NODE_DIR:-$HOME/.local/node24}"
NODE_VERSION="${NODE_VERSION:-24.19.0}"
NOVA_PORT="${NOVA_PORT:-4317}"
NOVA_DATA_DIR="${NOVA_DATA_DIR:-$HOME/nova-data}"
NOVA_WORKSPACE="${NOVA_WORKSPACE:-$HOME/nova-workspace}"
LOG_DIR="${LOG_DIR:-$HOME/.local/log}"
SERVICE_NAME="${SERVICE_NAME:-nova}"
# "opensandbox" makes command execution real; "none" leaves it disabled.
SANDBOX_MODE="${SANDBOX_MODE:-opensandbox}"
OSB_PORT="${OSB_PORT:-18080}"
OSB_API_KEY="${OSB_API_KEY:-nova-local-sandbox}"

log() { printf '\n==> %s\n' "$*"; }
die() { printf '\nERROR: %s\n' "$*" >&2; exit 1; }

[ -f "$APP_DIR/package.json" ] || die "release missing at $APP_DIR (run scripts/deploy-instabox.sh first)"
command -v systemctl >/dev/null || die "needs systemd (user units)"

log "Ensuring Node.js ${NODE_VERSION} at ${NODE_DIR}"
if [ ! -x "$NODE_DIR/bin/node" ] || ! "$NODE_DIR/bin/node" -e 'process.exit(process.versions.node.startsWith("24.") ? 0 : 1)' 2>/dev/null; then
  tmp=$(mktemp -d)
  curl -fsSL "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.xz" -o "$tmp/node.tar.xz"
  tar -xJf "$tmp/node.tar.xz" -C "$tmp"
  rm -rf "$NODE_DIR"
  mv "$tmp/node-v${NODE_VERSION}-linux-x64" "$NODE_DIR"
  rm -rf "$tmp"
fi
"$NODE_DIR/bin/node" --version

log "Installing production dependencies in ${APP_DIR}"
cd "$APP_DIR"
PATH="$NODE_DIR/bin:$PATH" "$NODE_DIR/bin/npm" ci --omit=dev --no-audit --no-fund

log "Preparing data and workspace"
mkdir -p "$NOVA_DATA_DIR" "$NOVA_WORKSPACE" "$LOG_DIR" "$HOME/.config/nova" "$HOME/.config/systemd/user"
chmod 700 "$NOVA_DATA_DIR"

if [ "$SANDBOX_MODE" = "opensandbox" ]; then
  if command -v docker >/dev/null && docker info >/dev/null 2>&1 && command -v uvx >/dev/null; then
    log "Installing the OpenSandbox control plane"
    OSB_PORT="$OSB_PORT" OSB_API_KEY="$OSB_API_KEY" WORKSPACE="$NOVA_WORKSPACE" LOG_DIR="$LOG_DIR" \
      bash "$APP_DIR/deploy/install-opensandbox.sh"
  else
    echo "Docker, Docker access, or uvx is missing; leaving command execution disabled."
    SANDBOX_MODE="none"
  fi
fi

ENV_FILE="${ENV_FILE:-$HOME/.config/nova/nova.env}"
if [ ! -f "$ENV_FILE" ]; then
  cat > "$ENV_FILE" <<EOF
# nova environment. Keep mode 0600.
NOVA_HOST=127.0.0.1
NOVA_PORT=${NOVA_PORT}
NOVA_DATA_DIR=${NOVA_DATA_DIR}
NOVA_WORKSPACE=${NOVA_WORKSPACE}
NOVA_TRUST_PROXY=false
# A channel turn may wait on a tool approval; keep it well above the web default.
NOVA_CHANNEL_TIMEOUT_MS=900000
# Fill these in, then: systemctl --user restart ${SERVICE_NAME}
# NOVA_PROVIDER=openai
# NOVA_MODEL=gpt-5.1
# OPENAI_API_KEY=replace-me
EOF
  if [ "$SANDBOX_MODE" = "opensandbox" ]; then
    cat >> "$ENV_FILE" <<EOF
NOVA_SANDBOX=opensandbox
NOVA_SANDBOX_SERVER=127.0.0.1:${OSB_PORT}
NOVA_SANDBOX_API_KEY=${OSB_API_KEY}
NOVA_SANDBOX_IMAGE=alpine:3.20
NOVA_SANDBOX_NETWORK=deny
NOVA_SANDBOX_TIMEOUT_SECONDS=300
EOF
  fi
  chmod 600 "$ENV_FILE"
  echo "Wrote $ENV_FILE (no provider key yet)"
fi

# A redeploy must pick up settings added since the env file was written, without
# touching values the operator has already set (the provider key, a tunnel URL).
ensure_env() {
  local key="$1" value="$2" note="${3:-}"
  if grep -qE "^${key}=" "$ENV_FILE" 2>/dev/null; then return 0; fi
  [ -n "$note" ] && printf '# %s\n' "$note" >> "$ENV_FILE"
  printf '%s=%s\n' "$key" "$value" >> "$ENV_FILE"
}
ensure_env NOVA_HOST 127.0.0.1
ensure_env NOVA_PORT "$NOVA_PORT"
ensure_env NOVA_DATA_DIR "$NOVA_DATA_DIR"
ensure_env NOVA_WORKSPACE "$NOVA_WORKSPACE"
ensure_env NOVA_TRUST_PROXY false
ensure_env NOVA_CHANNEL_TIMEOUT_MS 900000 "A channel turn may wait on a tool approval."
ensure_env NOVA_HEARTBEAT_ENABLED true "Proactive check: writes one notification when something needs the owner. No model call."
ensure_env NOVA_HEARTBEAT_INTERVAL_MS 1800000
ensure_env NOVA_QUIET_HOURS_START 23
ensure_env NOVA_QUIET_HOURS_END 8
ensure_env NOVA_HEARTBEAT_BUDGET_USD 0.3 "Daily proactive spend cap; the heartbeat stops once it is exceeded."
if [ "$SANDBOX_MODE" = "opensandbox" ]; then
  ensure_env NOVA_SANDBOX opensandbox
  ensure_env NOVA_SANDBOX_SERVER "127.0.0.1:${OSB_PORT}"
  ensure_env NOVA_SANDBOX_API_KEY "$OSB_API_KEY"
  ensure_env NOVA_SANDBOX_IMAGE alpine:3.20
  ensure_env NOVA_SANDBOX_NETWORK deny
  ensure_env NOVA_SANDBOX_TIMEOUT_SECONDS 300
fi
chmod 600 "$ENV_FILE"

log "Writing the user unit"
cat > "$HOME/.config/systemd/user/${SERVICE_NAME}.service" <<EOF
[Unit]
Description=nova durable personal agent
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=${APP_DIR}
Environment=NODE_ENV=production
Environment=HOME=${HOME}
Environment=PATH=${NODE_DIR}/bin:/usr/local/bin:/usr/bin:/bin
EnvironmentFile=${ENV_FILE}
ExecStart=${NODE_DIR}/bin/node ${APP_DIR}/node_modules/tsx/dist/cli.mjs ${APP_DIR}/src/server.ts
Restart=on-failure
RestartSec=3
TimeoutStopSec=20
StandardOutput=append:${LOG_DIR}/${SERVICE_NAME}.log
StandardError=append:${LOG_DIR}/${SERVICE_NAME}.log

[Install]
WantedBy=default.target
EOF

systemctl --user daemon-reload
systemctl --user enable "${SERVICE_NAME}"
systemctl --user restart "${SERVICE_NAME}"

log "Installing the nightly maintenance timer"
cat > "$HOME/.config/systemd/user/${SERVICE_NAME}-maintenance.service" <<EOF
[Unit]
Description=nova nightly backup and log rotation

[Service]
Type=oneshot
Environment=HOME=${HOME}
Environment=APP_DIR=${APP_DIR}
Environment=NOVA_DATA_DIR=${NOVA_DATA_DIR}
Environment=LOG_DIR=${LOG_DIR}
ExecStart=/usr/bin/env bash ${APP_DIR}/deploy/maintenance-instabox.sh
EOF
cat > "$HOME/.config/systemd/user/${SERVICE_NAME}-maintenance.timer" <<EOF
[Unit]
Description=Run nova maintenance nightly

[Timer]
OnCalendar=daily
RandomizedDelaySec=1800
Persistent=true

[Install]
WantedBy=timers.target
EOF
systemctl --user daemon-reload
systemctl --user enable --now "${SERVICE_NAME}-maintenance.timer"

if command -v loginctl >/dev/null; then
  loginctl enable-linger "$(id -un)" >/dev/null 2>&1 || true
fi

log "Health"
# The first start after an install compiles the TypeScript entry points through
# tsx, which takes several seconds; a single short probe reports a false outage.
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
  echo "Health failed; last lines of ${LOG_DIR}/${SERVICE_NAME}.log:"
  tail -n 40 "${LOG_DIR}/${SERVICE_NAME}.log" || true
  systemctl --user status "${SERVICE_NAME}" --no-pager | head -n 20 || true
  exit 1
fi
echo "$health_ok"
log "Done"
echo "App:    ${APP_DIR}"
echo "Data:   ${NOVA_DATA_DIR}"
echo "Env:    ${ENV_FILE}"
echo "Sandbox: ${SANDBOX_MODE}$([ "$SANDBOX_MODE" = "opensandbox" ] && echo " (127.0.0.1:${OSB_PORT})" || true)"
echo "Logs:   journalctl --user -u ${SERVICE_NAME} -f   (also ${LOG_DIR}/${SERVICE_NAME}.log)"
echo "Reach:  ssh -L ${NOVA_PORT}:127.0.0.1:${NOVA_PORT} instabox-xray-node"
