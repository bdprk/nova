# Web UI & UX Enhancements

## Sub-features
- Static asset serving for `/`, `/styles.css`, `/app.js`, `/ux-enhancements.js`, `/bot-faces.js`
- Keyboard-first command palette (`Ctrl+K` / `Cmd+K`), timed Undo Toast (`Ctrl+Z`), offline banner, self-explanatory sandbox badge tooltips

## How to get to it (user POV)
Open `http://127.0.0.1:<port>/` in a browser. All local `<script src="/...">` and `<link rel="stylesheet" href="/...">` tags referenced by `index.html` must return HTTP `200`.

## Driving it

Run `npm run test:ui` — it boots the server, drives headless Chrome over CDP,
and asserts the drawers, workspace CRUD, canvas viewer sandbox, and bot rail
render and work. `npm run screenshots` regenerates the README shots.

## Gotchas
- `src/server.ts` uses an explicit whitelist in `serveStatic()`. Any new file added under `web/` and linked from `web/index.html` must also be registered in `serveStatic()`, otherwise the browser silently receives a 404.
