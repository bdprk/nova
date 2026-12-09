# Deploying nova on Debian 12

Two installers live here. Pick the one that matches the host:

- `install-server.sh` — a dedicated VPS with ports 80/443 free: root-owned
  `/opt/nova`, nginx, Let's Encrypt. Everything in the rest of this file.
- `install-instabox.sh` — a shared box that already runs other services: a
  self-contained nova under one user's home, no nginx, no new public port, run
  by a user-level systemd unit. See [Shared box](#shared-box-no-nginx-no-public-port)
  below.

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

On the shared-box layout the uploader moves the running release to
`$HOME/nova.prev` before unpacking the new one. A failed install can be rolled
back without rebuilding:

```bash
bash $HOME/nova/deploy/rollback-instabox.sh
```

The script stops the unit, moves the replaced release aside, restores
`nova.prev`, and waits for `/api/health`. It rolls back code only; if a release
changed the database schema, restore the matching backup first (below) and swap
the data directory while the service is stopped.

## Backups

```bash
bash /opt/nova/deploy/backup.sh
```

It writes a consistent `VACUUM INTO` SQLite copy and a workspace tarball under
`/var/backups/nova`, keeping 14 of each. Add a cron entry:

```cron
15 4 * * * /opt/nova/deploy/backup.sh >> /var/log/nova-backup.log 2>&1
```

## Restore

Restore the newest archive into an empty directory, or name a stamp:

```bash
BACKUP_DIR=/var/backups/nova \
TARGET=/var/lib/nova/restore-check \
NODE_BIN=/opt/node24/bin/node \
bash /opt/nova/deploy/restore.sh
```

The restore writes the identity database, every shard database, each shard's
workspace/skills/MCP/channels/vector state, and the root channel tokens and
policy. It runs `PRAGMA integrity_check` on every restored database before it
reports success. A non-empty target is refused unless `RESTORE_FORCE=1`; that
guard is deliberate, because the usual mistake is restoring over live data.

To replace a live data directory safely:

```bash
systemctl stop nova
mv /var/lib/nova/data /var/lib/nova/data.before-restore
mkdir -m 700 /var/lib/nova/data
BACKUP_DIR=/var/backups/nova TARGET=/var/lib/nova/data \
NODE_BIN=/opt/node24/bin/node bash /opt/nova/deploy/restore.sh
systemctl start nova
```

Keep `data.before-restore` until the restored instance has been checked.

## Run one drill

A full backup → restore → upgrade → rollback cycle is cheap enough to run on a
maintenance window. The sequence used on the shared box:

1. `backup.sh` with the live data directory.
2. `restore.sh` into a fresh `~/nova-restore-data`; verify the identity row and
   one workspace file, then remove the directory.
3. `scripts/deploy-instabox.sh` (or `deploy-instabox.ps1`): the uploader moves
   the running release to `nova.prev` and installs the new one.
4. Check `/api/health`, the release marker at `nova/.release`, and one new
   endpoint.
5. `deploy/rollback-instabox.sh`; check health and that the data still reads.
6. Upgrade again, so the final state is the new release.
7. If the drill created test accounts, restore the pre-drill backup into a
   fresh data directory while the service is stopped.

`node scripts/test-backup.mjs` exercises steps 1–2 on the machine that runs the
POSIX scripts; it now covers the restore path, not only the archive contents.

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

## Shared box (no nginx, no public port)

When the host already runs several services and has no spare public port, nova
can live entirely under one user account. This path adds no nginx site, opens
no firewall port, and touches nothing outside `$HOME`.

From the repository root on your machine:

```bash
SSH_ALIAS=instabox-xray-node \
SSH_CONFIG='C:/Users/you/instabox-ssh-config' \
bash scripts/deploy-instabox.sh
```

`SSH_ALIAS` is any `Host` in an ssh config, so the key and certificate stay
where they were issued. Overrides: `APP_DIR` (default `nova`), `NOVA_PORT`
(default `4317`), `NOVA_DATA_DIR`, `NOVA_WORKSPACE`.

The remote installer:

- unpacks the checkout into `~/nova` (it replaces that directory, nothing else);
- installs Node 24 into `~/.local/node24`, leaving the system Node alone;
- runs `npm ci --omit=dev` in `~/nova`;
- stands up a loopback-only OpenSandbox control plane as a second user unit
  (`opensandbox.service`), pulls the sandbox images, and points nova at it, so
  command execution is real rather than disabled; set `SANDBOX_MODE=none` to
  skip it;
- creates `~/nova-data`, `~/nova-workspace`, and `~/.config/nova/nova.env`
  (0600) once, without overwriting an existing env file;
- writes `~/.config/systemd/user/nova.service`, enables it, and turns on
  lingering so it survives logout and reboot;
- binds `NOVA_HOST=127.0.0.1` on `NOVA_PORT`, then checks `/api/health`.

The sandbox needs Docker and `uv`, and only works if the user can talk to the
Docker socket. Without them the installer prints a notice and leaves execution
disabled instead of failing the whole deploy. `deploy/install-opensandbox.sh`
can be re-run on its own; it writes `~/sandbox.toml` once (loopback host, its
own port, the workspace as the single allowed mount) and keeps it afterwards.

Because the listener is loopback-only, reach it through a tunnel:

```bash
ssh -L 4317:127.0.0.1:4317 instabox-xray-node
# then open http://127.0.0.1:4317
```

The first account to register becomes the admin. Add the provider key either in
the admin panel (Settings → Model, stored in `auth.sqlite` and shared by every
account) or in `~/.config/nova/nova.env`:

```bash
NOVA_PROVIDER=openai
NOVA_MODEL=gpt-5.1
# put the key on NOVA_API_KEY: the app reads NOVA_* first, and one name works
# for any provider id, including an OpenAI-compatible base URL
NOVA_API_KEY=...
# NOVA_BASE_URL=...    # only for a non-default or self-hosted endpoint
```

Then `systemctl --user restart nova`. If no key is set, the app still boots and
the login page works; only the model call fails until it is configured.

Operate it with:

```bash
systemctl --user status nova
systemctl --user status opensandbox
journalctl --user -u nova -f        # also ~/.local/log/nova.log
journalctl --user -u opensandbox -f
```

The installer also enables `nova-maintenance.timer`, which runs nightly
(`Persistent=true`, so a missed run happens after boot). It writes a consistent
`VACUUM INTO` snapshot of the identity database and every account shard to
`~/nova-backups`, keeps the newest three, and rotates `nova.log` and
`opensandbox.log` once they pass 10 MB. Run it by hand with:

```bash
systemctl --user start nova-maintenance.service
tail -n 5 ~/.local/log/maintenance.log
```

`deploy/backup.sh` defaults to the root-VPS paths; the maintenance unit passes
the shared-box paths through `APP_DIR` and `NOVA_DATA_DIR`.

### What a backup contains

Each `shards-<stamp>.tar.gz` holds, per account: a `VACUUM INTO` copy of
`nova.sqlite`, plus the workspace, `skills`, `skills-drafts`, `mcp`, `channels`
and `logs` folders and `policy.json`/`memory-vectors.sqlite` when present. The
root `channels/channels.json` (which holds the IM tokens and owner bindings) and
root `policy.json` are in the `root-<stamp>` folder. **These archives contain
credentials and private files**: keep `~/nova-backups` mode 0700 and copy it
somewhere encrypted; do not put it in a shared drive.

To restore, stop the service, extract the archive over `~/nova-data` (the
`.sqlite` files are already consistent, so no WAL replay is needed), and start
it again:

```bash
systemctl --user stop nova
tar xzf ~/nova-backups/shards-<stamp>.tar.gz -C /tmp/nova-restore
# copy shards-<stamp>/*.sqlite and *-state.tar.gz contents back into
# ~/nova-data/users/<id>/, and root-<stamp>/* into ~/nova-data/
systemctl --user start nova
```

Verify the sandbox path on the server:

```bash
cd ~/nova
set -a; . ~/.config/nova/nova.env; set +a
NOVA_SANDBOX_WORKSPACE=~/nova-workspace node --import tsx scripts/test-sandbox.mjs
```

Both units are user units with lingering enabled, so a normal reboot brings them
back without a login. On a managed box (instabox, and anything else that powers
the machine off instead of rebooting it) the *platform* can leave the box
stopped after `systemctl reboot`; start it again from the outside with
`instabox start <name>` and the units come up on their own. That is the
provider's lifecycle, not nova's, and it is why the reboot check has to look at
`uptime -p` before trusting the services.

Updates reuse the same command; `~/nova-data`, `~/nova-workspace`, and the env
file are preserved.
