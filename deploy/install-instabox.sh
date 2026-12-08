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

ENV_FILE="${ENV_FILE:-$HOME/.config/nova/nova.env}"
if [ ! -f "$ENV_FILE" ]; then
  cat > "$ENV_FILE" <<EOF
# nova environment. Keep mode 0600.
NOVA_HOST=127.0.0.1
NOVA_PORT=${NOVA_PORT}
NOVA_DATA_DIR=${NOVA_DATA_DIR}
NOVA_WORKSPACE=${NOVA_WORKSPACE}
NOVA_TRUST_PROXY=false
# Fill these in, then: systemctl --user restart ${SERVICE_NAME}
# NOVA_PROVIDER=openai
# NOVA_MODEL=gpt-5.1
# OPENAI_API_KEY=replace-me
EOF
  chmod 600 "$ENV_FILE"
  echo "Wrote $ENV_FILE (no provider key yet)"
fi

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
echo "Logs:   journalctl --user -u ${SERVICE_NAME} -f   (also ${LOG_DIR}/${SERVICE_NAME}.log)"
echo "Reach:  ssh -L ${NOVA_PORT}:127.0.0.1:${NOVA_PORT} instabox-xray-node"
