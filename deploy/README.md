# Deploying aedot on Debian 12 (Huawei Cloud Singapore)

This document records the two servers that were inspected and the recommended deployment. It does not contain credentials.

## Current deployment

- URL: **https://aedot.188.239.19.15.sslip.io**
- Basic-auth user: `aedot` (password delivered separately; stored in `/etc/nginx/.aedot.htpasswd`)
- Service: `aedot.service`, Node 24 in `/opt/node24`, app in `/opt/aedot`, data in `/var/lib/aedot`
- Model provider: **magpie**, reached through a reverse SSH tunnel. The VPS listens on `127.0.0.1:13425`, forwarded from the Windows PC's `127.0.0.1:3425`. Nothing on the gateway is exposed publicly.
- Server model config: `/etc/aedot/pi/models.json` is a snapshot of the local pi `magpie` provider with `baseUrl` changed to the tunnel. When models are added in Magpie, refresh it with:

  ```bash
  SSH_HOST=188.239.19.15 SSH_KEY="C:/Users/trevv/.ssh/huawei_singapore.pem"   bash deploy/sync-magpie.sh
  ```
- PC side: `%LOCALAPPDATA%\aedot\magpie-tunnel.ps1` runs a reconnect loop; a copy of `start-tunnel.vbs` is in the user's Startup folder. The SSH key was copied to `C:\Users\trevv\.ssh\huawei_singapore.pem`.
- Consequence: the PC and Magpie must stay running for model calls. If the PC sleeps or the tunnel drops, aedot's UI stays up but requests fail until the tunnel reconnects. Magpie's own model chooser still decides which models the gateway serves; aedot lists the same model IDs and can switch between them in its UI.

`sslip.io` is used so HTTPS works without changing DNS records. To move to a real subdomain later: create the A record, then rerun `install-server.sh` with the new `DOMAIN` (certbot issues a new certificate).

## Server assessment

### Huawei Cloud Singapore (`188.239.19.15`)

| Item | Value |
| --- | --- |
| OS | Debian 12 (bookworm), kernel 6.1 |
| CPU | 2 vCPU, Intel Xeon Gold 6278C |
| RAM | 972 MiB total, 2 GiB swap, about 510 MiB available |
| Disk | 40 GB, about 33 GB free |
| Existing services | nginx 1.22 on 80/443, Stalwart mail (~245 MB RSS), Komari monitor, InstaBox keepalive, fail2ban |
| Existing site | `mail.bdprk.com` only; certbot 2.1.0 installed |
| Node | 18.20.4 (too old for aedot; install Node 24 under `/opt/node24`) |

**Verdict: suitable as the primary host**, with these constraints:

- Use the existing nginx; Caddy would conflict with ports 80/443. The provided site config leaves `mail.bdprk.com` untouched.
- 1 GB RAM is tight but workable for a Node process with SQLite, no browser, and `--max-old-space-size=384`.
- Install only production dependencies (`npm ci --omit=dev`) and keep the 2 GB swap.
- Do not run Docker or a desktop sandbox on this box.
- Add a subdomain (for example `aedot.bdprk.com`) with an A record to `188.239.19.15` before requesting a certificate.

### Vultr Seattle (`45.76.244.253`)

| Item | Value |
| --- | --- |
| OS | Debian 12 |
| CPU / RAM / disk | 1 vCPU / ~512 MB / 8.9 GB |
| Current reachability | TCP 22 accepts, but SSH banner times out after 8 s |

**Verdict: not recommended as the primary host.** It is too small for a Node 24 install plus the model SDK dependencies, and the SSH daemon is currently not answering. Check the Vultr console (power state, firewall, SSH service) before using it at all. If recovered, it can serve as a cold standby or monitoring box, not as the main agent.

## What the server needs

1. A **DNS record**: `aedot.bdprk.com` → `188.239.19.15` (or another subdomain).
2. A **hosted model key** reachable from the VPS: OpenRouter, OpenAI, Anthropic, DeepSeek, Google, etc. The local pi gateway on the Windows machine listens on `127.0.0.1:3425` and is not reachable from Singapore; the reverse tunnel exposes it only on the VPS loopback.
3. A **basic-auth password** for nginx, or another auth layer. Never expose aedot without authentication.
4. Ports 80 and 443 open. They already are for nginx.

## Install

From the repository root on the Windows machine:

```bash
SSH_HOST=188.239.19.15 \
SSH_KEY="D:/用户/trevv/桌面/矩阵/1-华为云-新加坡/SSH登录/recovery-key.pem" \
bash deploy/upload.sh
```

The first run stops a service that does not exist yet and reports that installation is still required. Then, on the server:

```bash
ssh -i "D:/用户/trevv/桌面/矩阵/1-华为云-新加坡/SSH登录/recovery-key.pem" root@188.239.19.15

DOMAIN=aedot.bdprk.com \
EMAIL=you@example.com \
BASIC_USER=aedot \
bash /opt/aedot/deploy/install-server.sh
```

The installer:

- installs Node 24 into `/opt/node24` (leaving the system Node 18 alone),
- creates the `aedot` service account and `/var/lib/aedot`,
- runs `npm ci --omit=dev`,
- installs `/etc/systemd/system/aedot.service`,
- writes an HTTP-only nginx site, issues a Let's Encrypt certificate with the webroot method, then installs the HTTPS reverse proxy with SSE-friendly settings,
- creates `/etc/nginx/.aedot.htpasswd` and prints a generated password once if one was not supplied,
- starts aedot only after a provider key is present.

Then edit the environment and restart:

```bash
nano /etc/aedot/aedot.env   # set OPENROUTER_API_KEY (or another provider), AEDOT_PROVIDER, AEDOT_MODEL
chmod 600 /etc/aedot/aedot.env
systemctl restart aedot
journalctl -u aedot -n 80 --no-pager
curl -fsS http://127.0.0.1:4317/api/health
```

Open `https://aedot.bdprk.com/` and sign in with the basic-auth user.

## Layout on the server

```
/opt/aedot/                 application code and node_modules (root-owned, read-only)
/opt/node24/                Node.js 24 runtime
/var/lib/aedot/data/        aedot.sqlite (+ WAL)
/var/lib/aedot/workspace/   sandboxed file workspace
/etc/aedot/aedot.env        provider keys and app config (0600)
/etc/systemd/system/aedot.service
/etc/nginx/sites-available/aedot
/etc/nginx/.aedot.htpasswd
```

## Updates

```bash
SSH_HOST=188.239.19.15 SSH_KEY="..." bash deploy/upload.sh
```

`/etc/aedot/aedot.env` and `/var/lib/aedot` are preserved.

## Backups

```bash
bash /opt/aedot/deploy/backup.sh
```

It writes a consistent `VACUUM INTO` SQLite copy and a workspace tarball under `/var/backups/aedot`, keeping 14 of each. Add a cron entry:

```cron
15 4 * * * /opt/aedot/deploy/backup.sh >> /var/log/aedot-backup.log 2>&1
```

## Security notes

- aedot binds `127.0.0.1:4317`; only nginx is public.
- Basic auth is the outer gate. Use a long password, or put Cloudflare Access / Tailscale in front instead.
- The model key lives in `/etc/aedot/aedot.env` with mode 0600. Do not put it in the repository or the browser.
- The workspace is a sandbox, not a VM. File overwrites and edits require an explicit approval in the UI.
- Existing mail services must not be touched. This deployment only adds a separate nginx site and systemd unit.

## Why not Caddy here

Ports 80/443 are already owned by nginx for `mail.bdprk.com`. Replacing it with Caddy would risk the mail panel and certificate renewal. The provided nginx configuration is the lower-risk option on this machine.