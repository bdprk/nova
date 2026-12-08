#!/usr/bin/env bash
# Upload this checkout to a Debian VPS and restart aedot.
# Run from the repository root on the Windows machine (Git Bash):
#
#   SSH_HOST=188.239.19.15 \
#   SSH_KEY="D:/用户/trevv/桌面/矩阵/1-华为云-新加坡/SSH登录/recovery-key.pem" \
#   bash deploy/upload.sh
#
# It does not modify /etc/aedot/aedot.env, so provider keys survive updates.
set -euo pipefail

: "${SSH_HOST:?set SSH_HOST, for example 188.239.19.15}"
SSH_KEY="${SSH_KEY:-}"
REMOTE_DIR="${REMOTE_DIR:-/opt/aedot}"
NODE_DIR="${NODE_DIR:-/opt/node24}"

SSH_OPTS=(-o BatchMode=yes -o StrictHostKeyChecking=accept-new -o ConnectTimeout=15)
if [ -n "$SSH_KEY" ]; then
  SSH_OPTS+=(-i "$SSH_KEY" -o IdentitiesOnly=yes)
fi

echo "==> uploading to root@${SSH_HOST}:${REMOTE_DIR}"
tar --exclude=node_modules --exclude=data --exclude=.git --exclude=.env \
    --exclude=aedot.config.json --exclude=agent-failure-log \
    -czf - . | ssh "${SSH_OPTS[@]}" "root@${SSH_HOST}" \
  "systemctl stop aedot 2>/dev/null || true; mkdir -p '${REMOTE_DIR}'; rm -rf '${REMOTE_DIR}/src' '${REMOTE_DIR}/web' '${REMOTE_DIR}/docs' '${REMOTE_DIR}/scripts' '${REMOTE_DIR}/deploy'; tar xzf - -C '${REMOTE_DIR}'"

echo "==> installing production dependencies"
ssh "${SSH_OPTS[@]}" "root@${SSH_HOST}" \
  "cd '${REMOTE_DIR}' && PATH='${NODE_DIR}/bin:\$PATH' '${NODE_DIR}/bin/npm' ci --omit=dev --no-audit --no-fund && chown -R root:root '${REMOTE_DIR}' && chmod -R a+rX '${REMOTE_DIR}'"

echo "==> restarting"
ssh "${SSH_OPTS[@]}" "root@${SSH_HOST}" \
  "systemctl daemon-reload && systemctl restart aedot && sleep 2 && systemctl --no-pager --lines=8 status aedot"

echo "==> health"
ssh "${SSH_OPTS[@]}" "root@${SSH_HOST}" \
  "curl -fsS --max-time 5 http://127.0.0.1:4317/api/health || { echo; echo 'health failed; see journalctl -u aedot -n 80'; exit 1; }"
echo