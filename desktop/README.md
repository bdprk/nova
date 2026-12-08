# aedot desktop (MyGo)

A native Windows desktop app that wraps the aedot web UI and manages its local backend, tray, startup, and the optional Magpie tunnel. Built with [MyGo](https://github.com/egoist/mygo) v0.11.1: one small Go binary, WebView2 window, no Electron/webview bundling.

## What the desktop app does

- Opens a real WebView2 window at `http://127.0.0.1:4317` using the same web UI as the browser.
- Starts the Node/pi-durable backend automatically if it is not already running and waits for `/api/health`.
- Single instance: launching a second copy focuses the first instead of starting a duplicate.
- System tray: left-click shows/hides the window; right-click opens a menu with a quit item.
- Closing the window hides it to the tray; "Quit" in the tray menu really exits.
- Sets itself to start when you log in (`mygo.App.SetOpenAtLogin(true)`).
- Optional remote tunnel: when `AEDOT_REMOTE=1`, a Go-managed `ssh -R 127.0.0.1:13425:127.0.0.1:3425` keeps the Huawei VPS connection alive (replaces the old PowerShell/Startup script).
- Exposes MyGo bindings `Control.Status`, `Control.RestartBackend`, `Control.Quit`, `Control.TunnelStatus`, `Control.StartTunnel`, `Control.StopTunnel` to the trusted page, plus a `status` event.

The webview trusts `http://127.0.0.1:4317` explicitly so bindings work in production builds.

## Install the built app

The packaged installer is:

```
desktop/build/windows-amd64/aedot-setup-0.1.0-amd64.exe
```

It installs `aedot.exe`, the icon, and an `app/` resource directory containing the Node backend and its runtime dependencies. After install the app starts from the Start menu and is registered for login startup.

For development without installing:

```
desktop/build/windows-amd64/aedot.exe
```

The dev executable next to the repository uses the source tree's `node_modules`, `src`, and `web` directly.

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

Currently `resources/app` contains: `package.json`, `package-lock.json`, `tsconfig.json`, `src/`, `scripts/`, `web/`, and `node_modules/{@earendil-works,tsx,esbuild,@esbuild}`. Packaged installs keep user data in `%LOCALAPPDATA%edot\data` so updates do not replace the SQLite database or workspace.

## Model access

The desktop app uses the real local pi/Magpie config at `%USERPROFILE%\.pi\agent\models.json` by default, so every model you see in Magpie's picker is available in aedot's model dropdown. No tunnel is needed for local use.

When you enable `AEDOT_REMOTE=1`, the Go tunnel manager forwards the VPS port `13425` to the local Magpie `3425`, and the VPS keeps its own snapshot of the model catalog at `/etc/aedot/pi/models.json`.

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
- `resources/icon.png` — app/installer icon (dark tile, Geist "a", single blue accent)
- `../integrations/magpie-agent` — Magpie agent plugin (aedot row + model picker)