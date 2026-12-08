#!/usr/bin/env bash
# Install or upgrade aedot on a Debian 12 VPS.
# Run as root after the release has been uploaded to /opt/aedot.
#
# Required:
#   DOMAIN        public hostname, e.g. aedot.bdprk.com
#   EMAIL         Let's Encrypt account email
# Optional:
#   BASIC_USER    nginx basic-auth user (default: aedot)
#   BASIC_PASS    basic-auth password; generated if omitted
#   PUBLIC_IP     expected A record (default: 188.239.19.15)
#   SKIP_DNS_CHECK=1
#   SKIP_CERTBOT=1
set -euo pipefail

APP_DIR=/opt/aedot
DATA_DIR=/var/lib/aedot
NODE_DIR=/opt/node24
NODE_VERSION="${NODE_VERSION:-24.19.0}"
DOMAIN="${DOMAIN:-}"
EMAIL="${EMAIL:-}"
BASIC_USER="${BASIC_USER:-aedot}"
BASIC_PASS="${BASIC_PASS:-}"
PUBLIC_IP="${PUBLIC_IP:-188.239.19.15}"

log() { printf '\n==> %s\n' "$*"; }
die() { printf '\nERROR: %s\n' "$*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || die "run as root"
[ -f "$APP_DIR/package.json" ] || die "release missing at $APP_DIR (upload it first)"
[ -n "$DOMAIN" ] || die "set DOMAIN, for example: DOMAIN=aedot.bdprk.com EMAIL=you@example.com bash install-server.sh"
[ -n "$EMAIL" ] || die "set EMAIL for Let's Encrypt"

log "Installing base packages"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq ca-certificates curl xz-utils apache2-utils certbot python3-certbot-nginx >/dev/null

log "Ensuring Node.js ${NODE_VERSION} at ${NODE_DIR}"
if [ ! -x "$NODE_DIR/bin/node" ] || ! "$NODE_DIR/bin/node" -e 'process.exit(process.versions.node.startsWith("24.") ? 0 : 1)' 2>/dev/null; then
  tmp=$(mktemp -d)
  curl -fsSL "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.xz" -o "$tmp/node.tar.xz"
  tar -xJf "$tmp/node.tar.xz" -C /opt
  rm -rf "$NODE_DIR"
  mv "/opt/node-v${NODE_VERSION}-linux-x64" "$NODE_DIR"
  rm -rf "$tmp"
fi
"$NODE_DIR/bin/node" --version

log "Creating service account and data directories"
if ! id aedot >/dev/null 2>&1; then
  useradd --system --create-home --home-dir /opt/aedot --shell /usr/sbin/nologin aedot
fi
mkdir -p "$DATA_DIR/data" "$DATA_DIR/workspace" /etc/aedot /var/www/certbot
chown -R aedot:aedot "$DATA_DIR"
chmod 700 "$DATA_DIR"

log "Installing runtime dependencies (this is the slow step on 1 GB RAM)"
cd "$APP_DIR"
if [ -f package-lock.json ]; then
  PATH="$NODE_DIR/bin:$PATH" "$NODE_DIR/bin/npm" ci --omit=dev --no-audit --no-fund
else
  PATH="$NODE_DIR/bin:$PATH" "$NODE_DIR/bin/npm" install --omit=dev --no-audit --no-fund
fi
chown -R root:root "$APP_DIR"
chmod -R a+rX "$APP_DIR"

log "Installing environment file"
if [ ! -f /etc/aedot/aedot.env ]; then
  cp "$APP_DIR/deploy/aedot.env.example" /etc/aedot/aedot.env
  chmod 600 /etc/aedot/aedot.env
  echo "Created /etc/aedot/aedot.env — add a provider API key before the service will work."
fi

log "Installing systemd unit"
install -m 0644 "$APP_DIR/deploy/aedot.service" /etc/systemd/system/aedot.service
systemctl daemon-reload
systemctl enable aedot

log "Configuring nginx for ${DOMAIN}"
sed "s/__DOMAIN__/${DOMAIN}/g" "$APP_DIR/deploy/nginx-aedot-http.conf" > "/etc/nginx/sites-available/aedot"
ln -sfn /etc/nginx/sites-available/aedot /etc/nginx/sites-enabled/aedot
nginx -t
systemctl reload nginx

log "Basic auth"
if [ ! -s /etc/nginx/.aedot.htpasswd ]; then
  if [ -z "$BASIC_PASS" ]; then
    BASIC_PASS=$(openssl rand -base64 18)
    echo "Generated basic-auth password for ${BASIC_USER}: ${BASIC_PASS}"
    echo "Store it now; it will not be shown again."
  fi
  htpasswd -bc /etc/nginx/.aedot.htpasswd "$BASIC_USER" "$BASIC_PASS"
  chmod 640 /etc/nginx/.aedot.htpasswd
  chown root:www-data /etc/nginx/.aedot.htpasswd
fi

if [ "${SKIP_CERTBOT:-0}" != "1" ]; then
  log "Checking DNS for ${DOMAIN}"
  resolved=$(getent ahostsv4 "$DOMAIN" | awk '{print $1}' | sort -u | tr '\n' ' ' || true)
  echo "resolved: ${resolved:-<none>} expected: ${PUBLIC_IP}"
  if [ "${SKIP_DNS_CHECK:-0}" != "1" ] && ! printf '%s\n' "$resolved" | grep -qw "$PUBLIC_IP"; then
    die "A record does not point at ${PUBLIC_IP}. Fix DNS, or set SKIP_DNS_CHECK=1 and SKIP_CERTBOT=1 for an HTTP-only install."
  fi
  log "Issuing certificate"
  certbot certonly --webroot -w /var/www/certbot -d "$DOMAIN" \
    --non-interactive --agree-tos -m "$EMAIL" --keep-until-expiring
else
  log "Skipping certbot (SKIP_CERTBOT=1); the HTTPS block will not load without a certificate."
fi

if [ "${SKIP_CERTBOT:-0}" != "1" ]; then
  log "Installing the HTTPS reverse proxy"
  sed "s/__DOMAIN__/${DOMAIN}/g" "$APP_DIR/deploy/nginx-aedot.conf" > "/etc/nginx/sites-available/aedot"
  nginx -t
  systemctl reload nginx
fi

if grep -qE '^[A-Z_]*API_KEY=replace-me' /etc/aedot/aedot.env || ! grep -qE '^([A-Z_]*API_KEY=|PI_AGENT_DIR=)' /etc/aedot/aedot.env; then
  log "Provider key missing"
  echo "Edit /etc/aedot/aedot.env, set OPENROUTER_API_KEY (or another provider), then run:"
  echo "  systemctl restart aedot"
else
  log "Starting aedot"
  systemctl restart aedot
  sleep 2
  curl -fsS --max-time 5 http://127.0.0.1:4317/api/health || {
    echo "Health check failed; inspect: journalctl -u aedot -n 80 --no-pager"
  }
fi

log "Done"
echo "Site: https://${DOMAIN}/ (basic auth user: ${BASIC_USER})"
echo "Logs: journalctl -u aedot -f"
echo "Data: ${DATA_DIR}"
echo "Health: curl -u ${BASIC_USER} http://127.0.0.1:4317/api/health"