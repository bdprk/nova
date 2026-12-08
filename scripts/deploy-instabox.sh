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

SSH_ARGS=(-o BatchMode=yes -o ConnectTimeout=20)
[ -n "$SSH_CONFIG" ] && SSH_ARGS+=(-F "$SSH_CONFIG")

root=$(cd "$(dirname "$0")/.." && pwd)

echo "==> packaging ${root}"
tar --exclude=./node_modules --exclude=./data --exclude=./.git --exclude=./.env \
    --exclude=./nova.config.json --exclude=./agent-failure-log --exclude=./desktop/build \
    --exclude=./desktop/resources --exclude=./docs/screenshots \
    -czf - -C "$root" . | ssh "${SSH_ARGS[@]}" "$SSH_ALIAS" \
  "set -e; rm -rf \"\$HOME/${APP_DIR}\"; mkdir -p \"\$HOME/${APP_DIR}\"; tar xzf - -C \"\$HOME/${APP_DIR}\""

echo "==> installing on ${SSH_ALIAS}"
ssh "${SSH_ARGS[@]}" "$SSH_ALIAS" \
  "APP_DIR=\"\$HOME/${APP_DIR}\" NOVA_PORT=${NOVA_PORT} bash \"\$HOME/${APP_DIR}/deploy/install-instabox.sh\""