# Canvases

A canvas is a self-contained HTML page the agent builds for the owner. It
appears as a transcript card (`.canvas-entry`), is listed in the Canvas drawer
(`.canvas-card`), and opens in an opaque-origin iframe whose policy denies
network access.

## Sub-features

- `canvas-create` makes a new HTML file under `canvases/` without overwriting an existing title.
- `canvas-card` commits a pointer card in the transcript with title, description, and path.
- `canvas-drawer` lists canvases newest-first from the filesystem.
- `canvas-preview` opens the page in the sandboxed viewer or a new tab.
- `canvas-delete` removes one canvas from the drawer when its file is deleted.
- `canvas-isolation` blocks external scripts, styles, images, forms, and `fetch`.

## How to get to it (user POV)

- Ask the assistant in chat: “做一个发布看板画布” / “build a release board canvas”.
- Open the `画布` item in the sidebar nav; click a canvas card.
- The transcript card’s `打开` button (`.canvas-entry-open`) opens the same viewer.
- The workspace drawer shows the `canvases/` folder; open it to see the HTML files.

## Driving it

`npm run test:canvas` drives the real path with a stub model: `create_canvas`
writes the file, a card is committed, the list API sees it, and the preview
route serves the sandboxed CSP. `npm run test:ui` additionally asserts the
drawer, viewer frame, and `sandbox=”allow-scripts”` attribute in a real browser.

## Gotchas

- The chat path needs a model provider; a fresh instance without one returns
  `503 model_not_configured`. The stub-based tests supply one.
- `.canvas-entry` is the transcript card; `.canvas-card` is the drawer button.
- External assets and network calls are blocked by design; a canvas needing a
  CDN script or remote image renders broken, and that is not a regression.
- The preview route requires the session cookie; fetch it through the app, not
  directly.
- Deleting the file removes the canvas from the drawer on next open; the
  transcript card remains as a historical pointer.
- There is no public share link in this slice; a “copy link” test is out of scope.
