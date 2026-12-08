#!/usr/bin/env bash
# Install a loopback-only OpenSandbox control plane as a user unit.
#
# nova's `opensandbox` sandbox mode talks to this control plane to run commands
# in a throwaway container with the workspace mounted. Binding it to 127.0.0.1
# keeps the API off the network, so no auth token has to leave the box and no
# extra public port is opened.
#
# Needs Docker and uv. Requires the user to be able to talk to the Docker socket
# (usually the `docker` group), because the control plane creates the sandboxes.
set -euo pipefail

OSB_PORT="${OSB_PORT:-18080}"
OSB_API_KEY="${OSB_API_KEY:-nova-local-sandbox}"
OSB_VERSION="${OSB_VERSION:-1.3.0}"
WORKSPACE="${WORKSPACE:-$HOME/nova-workspace}"
CONFIG="${CONFIG:-$HOME/sandbox.toml}"
LOG_DIR="${LOG_DIR:-$HOME/.local/log}"
SERVICE_NAME="${SERVICE_NAME:-opensandbox}"
EXEC_IMAGE="${EXEC_IMAGE:-opensandbox/execd:v1.1.0}"
EGRESS_IMAGE="${EGRESS_IMAGE:-opensandbox/egress:v1.1.7}"

log() { printf '\n==> %s\n' "$*"; }
die() { printf '\nERROR: %s\n' "$*" >&2; exit 1; }

command -v docker >/dev/null || die "docker is not installed"
docker info >/dev/null 2>&1 || die "cannot talk to the Docker socket; add the user to the docker group"
command -v uvx >/dev/null || die "uvx is missing; install uv first (https://docs.astral.sh/uv/)"

log "Preparing ${WORKSPACE} and ${CONFIG}"
mkdir -p "$WORKSPACE" "$LOG_DIR" "$HOME/.local/bin" "$HOME/.config/systemd/user"

if [ ! -f "$CONFIG" ]; then
  uvx "opensandbox-server@${OSB_VERSION}" init-config "$CONFIG" --example docker
  # Loopback only, a port that does not collide with whatever else is on the
  # box, and exactly one host path the agent may mount.
  python3 - "$CONFIG" "$OSB_PORT" "$OSB_API_KEY" "$WORKSPACE" <<'PY'
import sys

path, port, key, workspace = sys.argv[1:5]
text = open(path).read()
text = text.replace('host = "0.0.0.0"', 'host = "127.0.0.1"', 1)
text = text.replace('port = 8080', f'port = {port}', 1)
text = text.replace('allowed_host_paths = []', f'allowed_host_paths = ["{workspace}"]', 1)
text = text.replace('# api_key = "your-secret-api-key"', f'api_key = "{key}"', 1)
open(path, "w").write(text)
PY
  echo "Wrote $CONFIG"
else
  echo "Keeping existing $CONFIG"
fi

log "Pulling the sandbox images"
docker pull -q "$EXEC_IMAGE" >/dev/null
docker pull -q "$EGRESS_IMAGE" >/dev/null

log "Writing the launcher and unit"
cat > "$HOME/.local/bin/opensandbox-server" <<EOF
#!/bin/sh
export SANDBOX_CONFIG_PATH=${CONFIG}
export OPEN_SANDBOX_API_KEY=${OSB_API_KEY}
exec "$(command -v uvx)" opensandbox-server@${OSB_VERSION} --config ${CONFIG}
EOF
chmod 700 "$HOME/.local/bin/opensandbox-server"

cat > "$HOME/.config/systemd/user/${SERVICE_NAME}.service" <<EOF
[Unit]
Description=OpenSandbox control plane for nova
After=network-online.target docker.service
Wants=network-online.target

[Service]
Type=simple
Environment=HOME=${HOME}
Environment=PATH=${HOME}/.local/bin:/usr/local/bin:/usr/bin:/bin
ExecStart=${HOME}/.local/bin/opensandbox-server
Restart=on-failure
RestartSec=5
TimeoutStopSec=20
StandardOutput=append:${LOG_DIR}/${SERVICE_NAME}.log
StandardError=append:${LOG_DIR}/${SERVICE_NAME}.log

[Install]
WantedBy=default.target
EOF

systemctl --user daemon-reload
systemctl --user enable --now "$SERVICE_NAME"

log "Health"
healthy=""
for _ in $(seq 1 60); do
  if healthy=$(curl -fsS --max-time 3 "http://127.0.0.1:${OSB_PORT}/health" 2>/dev/null); then
    break
  fi
  systemctl --user is-active --quiet "$SERVICE_NAME" || break
  sleep 1
done
if [ -z "$healthy" ]; then
  tail -n 40 "${LOG_DIR}/${SERVICE_NAME}.log" || true
  exit 1
fi

echo "$healthy"
log "Done"
echo "Control plane: http://127.0.0.1:${OSB_PORT} (loopback only)"
echo "Config:        ${CONFIG}"
echo "Logs:          journalctl --user -u ${SERVICE_NAME} -f"
echo "nova settings: NOVA_SANDBOX=opensandbox NOVA_SANDBOX_SERVER=127.0.0.1:${OSB_PORT}"
