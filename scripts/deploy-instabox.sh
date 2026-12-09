#!/usr/bin/env bash
# Upload this checkout to a box over a plain SSH config host and install it
# beside whatever else runs there.
#
#   APP_DIR=~/nova SSH_ALIAS=instabox-xray-node bash scripts/deploy-instabox.sh
#
# SSH_ALIAS is any Host in an ssh config, so the key and certificate stay
# where instabox put them. The archive is piped through tar and the installer
# is run remotely; nothing is written back to the local checkout.
set -euo pipefail

SSH_ALIAS="${SSH_ALIAS:-instabox-xray-node}"
SSH_CONFIG="${SSH_CONFIG:-}"
APP_DIR="${APP_DIR:-nova}"
NOVA_PORT="${NOVA_PORT:-4317}"
SANDBOX_MODE="${SANDBOX_MODE:-opensandbox}"

SSH_ARGS=(-o BatchMode=yes -o ConnectTimeout=20)
[ -n "$SSH_CONFIG" ] && SSH_ARGS+=(-F "$SSH_CONFIG")

root=$(cd "$(dirname "$0")/.." && pwd)
RELEASE="${RELEASE:-$(git -C "$root" rev-parse --short HEAD 2>/dev/null || echo unknown)}"
if [ -n "$(git -C "$root" status --porcelain 2>/dev/null || true)" ]; then
  RELEASE="${RELEASE}-dirty"
fi

echo "==> packaging ${root} (${RELEASE})"
tar --exclude=./node_modules --exclude=./data --exclude=./.git --exclude=./.env \
    --exclude=./nova.config.json --exclude=./agent-failure-log --exclude=./.tinycode \
    --exclude=./desktop/build --exclude=./desktop/resources --exclude=./docs/screenshots \
    -czf - -C "$root" . | ssh "${SSH_ARGS[@]}" "$SSH_ALIAS" \
  "set -e; app=\"\$HOME/${APP_DIR}\"; prev=\"\$HOME/${APP_DIR}.prev\"; rm -rf \"\$prev\"; if [ -d \"\$app\" ]; then mv \"\$app\" \"\$prev\"; fi; mkdir -p \"\$app\"; tar xzf - -C \"\$app\"; printf '%s\n' '${RELEASE}' > \"\$app/.release\""

echo "==> installing on ${SSH_ALIAS}"
ssh "${SSH_ARGS[@]}" "$SSH_ALIAS" \
  "APP_DIR=\"\$HOME/${APP_DIR}\" NOVA_PORT=${NOVA_PORT} SANDBOX_MODE=${SANDBOX_MODE} bash \"\$HOME/${APP_DIR}/deploy/install-instabox.sh\""