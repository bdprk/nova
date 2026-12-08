#!/usr/bin/env bash
# Refresh the VPS copy of the Magpie model catalog from this Windows machine.
# Run after changing models in Magpie / pi:
#
#   SSH_HOST=203.0.113.10 SSH_KEY="C:/Users/trevv/.ssh/huawei_singapore.pem" \
#   bash deploy/sync-magpie.sh
set -euo pipefail

: "${SSH_HOST:?set SSH_HOST}"
SSH_KEY="${SSH_KEY:-C:/Users/trevv/.ssh/huawei_singapore.pem}"
REMOTE_DIR="${REMOTE_DIR:-/opt/nova}"

node - <<'NODE' | ssh -i "$SSH_KEY" -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=accept-new root@"$SSH_HOST" \
  "umask 027 && cat > /etc/nova/pi/models.json.new && chown root:nova /etc/nova/pi/models.json.new && chmod 640 /etc/nova/pi/models.json.new && mv /etc/nova/pi/models.json.new /etc/nova/pi/models.json && systemctl restart nova && sleep 2 && curl -fsS --max-time 5 http://127.0.0.1:4317/api/health"
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const dir = process.env.PI_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
const models = JSON.parse(fs.readFileSync(path.join(dir, "models.json"), "utf8"));
const magpie = models.providers.magpie;
if (!magpie) throw new Error("magpie provider not found in " + dir);
magpie.baseUrl = "http://127.0.0.1:13425/v1";
process.stdout.write(JSON.stringify({ providers: { magpie } }));
NODE
echo