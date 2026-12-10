# nova desktop (MyGo)

A native Windows desktop app that wraps the nova web UI and manages its local backend, tray, startup, and the optional Magpie tunnel. Built with [MyGo](https://github.com/egoist/mygo) v0.11.1: one small Go binary, WebView2 window, no Electron/webview bundling.

## What the desktop app does

- Opens a real WebView2 window at `http://127.0.0.1:4317` using the same web UI as the browser. If Windows has put 4317 in a Hyper-V/WSL excluded port range (binding fails with `EACCES`), the app falls back to a free loopback port instead of refusing to start.
- Starts the Node/pi-durable backend automatically if it is not already running and waits for `/api/health`.
- Single instance: launching a second copy focuses the first instead of starting a duplicate.
- System tray: left-click shows/hides the window; right-click opens a menu with a quit item.
- Closing the window hides it to the tray; "Quit" in the tray menu really exits.
- Sets itself to start when you log in (`mygo.App.SetOpenAtLogin(true)`).
- Hides MyGo's native title strip and caption buttons (`HideWindowButtons`) and
  draws one 44px row in the page: robot mark, then custom minimize, maximize /
  restore and close (hide-to-tray). The desktop window does not show “nova”
  twice or stack two sets of controls.
- Fits a restored window to the primary display's work area on launch. A saved
  position or the 1280×820 default can exceed a high-DPI laptop; the window is
  clamped and centered instead of opening with the rail or composer off-screen.
- At short heights the rail trims spacing and shows two full bot rows, so the
  conversation list and composer stay usable.
- Optional remote tunnel: when `NOVA_REMOTE=1`, a Go-managed `ssh -R 127.0.0.1:13425:127.0.0.1:3425` keeps the Huawei VPS connection alive (replaces the old PowerShell/Startup script).
- Exposes MyGo bindings `Control.Status`, `Control.RestartBackend`, `Control.Quit`, `Control.TunnelStatus`, `Control.StartTunnel`, `Control.StopTunnel` to the trusted page, plus a `status` event.

The webview trusts `http://127.0.0.1:4317` explicitly so bindings work in production builds.

## Install the built app

The packaged installer is:

```
desktop/build/windows-amd64/nova-setup-0.1.0-amd64.exe
```

It installs `nova.exe`, the icon, and an `app/` resource directory containing the Node backend and its complete production dependency closure. The installer is 57 MB (the executable is 11.5 MB); the uncompressed app folder is about 345 MB. After install the app starts from the Start menu and is registered for login startup.

Node.js 24+ must already be installed on the machine: `nova.exe` looks for
`NOVA_NODE`, then `node` on `PATH`, then the usual Windows install folders. The
installer does not bundle a Node runtime; without one the backend cannot start.

For development without installing:

```
desktop/build/windows-amd64/nova.exe
```

This executable also uses the `app/` folder beside it, not the repository's
`node_modules`; that is deliberate, because it is the shape the installer
ships. Run `desktop/sync-app.ps1` before building after any Node change.

### Coming from the old desktop build

An older installer kept its state under a directory named after the retired
product name. nova reads `%LOCALAPPDATA%\nova\data`, so run the copy once before
the first launch:

```powershell
npm run migrate:desktop -- --dry-run
npm run migrate:desktop
```

It copies rather than moves, and then rewrites the old document kinds in the
copied database, so the previous install stays untouched.

## Build from source

Go 1.27+ is required. A local install is at `D:/DevTools/Go127`.

```bash
cd desktop
export GOROOT=D:/DevTools/Go127
export PATH="D:/DevTools/Go127/bin:$PATH"
go build ./...          # compile check
go tool mygo build      # Windows exe + NSIS installer
```

The build bundles `resources/app/` next to the exe. To refresh that bundled backend after changing Node code:

```bash
bash desktop/sync-app.sh   # described below; also run manually if needed
```

Currently `resources/app` contains `package.json`, `package-lock.json`,
`tsconfig.json`, `src/`, `scripts/`, `web/`, and the full production dependency
closure from the lockfile (`desktop/copy-prod-modules.mjs`, about 237 packages
and 345 MB). Shipping the whole closure matters: pi-ai loads provider SDKs
lazily, so a hand-picked subset used to boot only while Node could walk up into
the repository's `node_modules`; an installed copy failed with
`ERR_MODULE_NOT_FOUND` on provider modules and channel SDKs. The isolated
bundle now boots with no repository parent and answers a stubbed model turn.
Packaged installs keep user data in `%LOCALAPPDATA%\nova\data` so updates do
not replace the SQLite database or workspace.

## Model access

The desktop app uses the real local pi/Magpie config at `%USERPROFILE%\.pi\agent\models.json` by default, so every model you see in Magpie's picker is available in nova's model dropdown. No tunnel is needed for local use.

When you enable `NOVA_REMOTE=1`, the Go tunnel manager forwards the VPS port `13425` to the local Magpie `3425`, and the VPS keeps its own snapshot of the model catalog at `/etc/nova/pi/models.json`.

## Development

```bash
go tool mygo dev        # development build with live reload
go test ./...           # no view tests yet
```

The username/password for the HTTPS site are the same as before and are stored on the server, not in this repository.

## Files

- `main.go` — window, backend lifecycle, tray, bindings
- `tunnel.go` — optional reverse SSH tunnel manager
- `mygo.json` — app identity/icon/packaging
- `resources/app/` — bundled Node backend
- `resources/icon.png` — app/installer icon (dark tile, robot face, single blue accent)
- `../integrations/magpie-agent` — Magpie agent plugin (nova row + model picker)
