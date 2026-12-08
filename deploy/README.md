# Deploying nova on Debian 12

nova runs as one Node process behind nginx. The installer assumes a Debian 12
host with systemd and nginx already present; it does not touch other sites on
the machine.

## Requirements

- A DNS record for the subdomain you will use, pointing at the host.
- A model provider key reachable from the host (or a tunnel to a local
  gateway).
- Ports 80 and 443 open, and nginx already serving whatever else is on the box.
- About 1 GB of RAM. nova is a Node process with SQLite; it does not need
  Docker.

## First install

From the repository root:

```bash
SSH_HOST=203.0.113.10 \
SSH_KEY="$HOME/.ssh/deploy_key" \
bash deploy/upload.sh
```

The first run stops a service that does not exist yet and reports that
installation is still required. Then, on the server:

```bash
DOMAIN=nova.example.com \
EMAIL=you@example.com \
BASIC_USER=nova \
bash /opt/nova/deploy/install-server.sh
```

The installer:

- installs Node 24 into `/opt/node24`, leaving the system Node alone;
- creates the `nova` service account and `/var/lib/nova`;
- runs `npm ci --omit=dev`;
- installs `/etc/systemd/system/nova.service`;
- writes an HTTP-only nginx site, issues a Let's Encrypt certificate with the
  webroot method, then installs the HTTPS reverse proxy with SSE-friendly
  settings;
- creates `/etc/nginx/.nova.htpasswd` and prints a generated password once if
  one was not supplied;
- starts nova only after a provider key is present.

Then edit the environment and restart:

```bash
nano /etc/nova/nova.env   # set OPENROUTER_API_KEY (or another provider), NOVA_PROVIDER, NOVA_MODEL
chmod 600 /etc/nova/nova.env
systemctl restart nova
journalctl -u nova -n 80 --no-pager
curl -fsS http://127.0.0.1:4317/api/health
```

## Layout on the server

```
/opt/nova/                  application code and node_modules (root-owned, read-only)
/opt/node24/                Node.js 24 runtime
/var/lib/nova/data/         nova.sqlite (+ WAL), workspace, skills, logs
/etc/nova/nova.env          provider keys and app config (0600)
/etc/systemd/system/nova.service
/etc/nginx/sites-available/nova
/etc/nginx/.nova.htpasswd
```

## Updates

```bash
SSH_HOST=203.0.113.10 SSH_KEY="$HOME/.ssh/deploy_key" bash deploy/upload.sh
```

`/etc/nova/nova.env` and `/var/lib/nova` are preserved.

## Backups

```bash
bash /opt/nova/deploy/backup.sh
```

It writes a consistent `VACUUM INTO` SQLite copy and a workspace tarball under
`/var/backups/nova`, keeping 14 of each. Add a cron entry:

```cron
15 4 * * * /opt/nova/deploy/backup.sh >> /var/log/nova-backup.log 2>&1
```

## Security notes

- nova binds `127.0.0.1:4317`; only nginx is public.
- Basic auth is the outer gate. Use a long password, or put an identity-aware
  proxy (Cloudflare Access, Tailscale) in front instead.
- The model key lives in `/etc/nova/nova.env` with mode 0600. Do not put it in
  the repository or the browser.
- The workspace is a sandbox, not a VM. File overwrites and edits require an
  explicit approval in the UI.
- Do not enable `NOVA_SANDBOX=local` on a public host: it runs commands directly
  on the VPS with no isolation. Use `opensandbox` with a reachable control
  plane instead.

## Why nginx and not Caddy

If ports 80/443 are already owned by nginx for another site, replacing it would
risk that site and its certificate renewal. The provided configuration adds a
separate server block and leaves existing sites untouched.
