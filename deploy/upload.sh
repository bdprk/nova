#!/usr/bin/env bash
# Upload this checkout to a Debian VPS and restart nova.
# Run from the repository root on the Windows machine (Git Bash):
#
#   SSH_HOST=203.0.113.10 \
#   SSH_KEY="D:/用户/trevv/桌面/矩阵/1-华为云-新加坡/SSH登录/recovery-key.pem" \
#   bash deploy/upload.sh
#
# It does not modify /etc/nova/nova.env, so provider keys survive updates.
set -euo pipefail

: "${SSH_HOST:?set SSH_HOST, for example 203.0.113.10}"
SSH_KEY="${SSH_KEY:-}"
REMOTE_DIR="${REMOTE_DIR:-/opt/nova}"
NODE_DIR="${NODE_DIR:-/opt/node24}"
# An explicit remote PATH: expanding the caller's $PATH from Windows Git Bash
# injects Windows paths and makes npm's install scripts fail with `spawn sh ENOENT`.
REMOTE_PATH="${REMOTE_PATH:-${NODE_DIR}/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin}"
# The backend port may not be the repo default (a co-hosted service can use another).
REMOTE_PORT="${REMOTE_PORT:-4317}"

SSH_OPTS=(-o BatchMode=yes -o StrictHostKeyChecking=accept-new -o ConnectTimeout=15)
if [ -n "$SSH_KEY" ]; then
  SSH_OPTS+=(-i "$SSH_KEY" -o IdentitiesOnly=yes)
fi

echo "==> uploading to root@${SSH_HOST}:${REMOTE_DIR}"
tar --exclude=node_modules --exclude=data --exclude=.git --exclude=.env \
    --exclude=nova.config.json --exclude=agent-failure-log \
    -czf - . | ssh "${SSH_OPTS[@]}" "root@${SSH_HOST}" \
  "systemctl stop nova 2>/dev/null || true; mkdir -p '${REMOTE_DIR}'; rm -rf '${REMOTE_DIR}/src' '${REMOTE_DIR}/web' '${REMOTE_DIR}/docs' '${REMOTE_DIR}/scripts' '${REMOTE_DIR}/deploy'; tar xzf - -C '${REMOTE_DIR}'"

echo "==> installing production dependencies"
ssh "${SSH_OPTS[@]}" "root@${SSH_HOST}" \
  "cd '${REMOTE_DIR}' && PATH='${REMOTE_PATH}' '${NODE_DIR}/bin/npm' ci --omit=dev --no-audit --no-fund && chown -R root:root '${REMOTE_DIR}' && chmod -R a+rX '${REMOTE_DIR}'"

echo "==> restarting"
ssh "${SSH_OPTS[@]}" "root@${SSH_HOST}" \
  "systemctl daemon-reload && systemctl restart nova && sleep 2 && systemctl --no-pager --lines=8 status nova"

echo "==> health"
ssh "${SSH_OPTS[@]}" "root@${SSH_HOST}" \
  "for i in 1 2 3 4 5 6 7 8 9 10; do curl -fsS --max-time 3 http://127.0.0.1:${REMOTE_PORT}/api/health && exit 0; sleep 1; done; echo; echo 'health failed; see journalctl -u nova -n 80'; exit 1"
echo