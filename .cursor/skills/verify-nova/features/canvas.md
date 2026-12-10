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

## Driving it with the CDP harness

Preconditions:

- `run --feature=canvas` starts the stub model, which responds to a message
  containing “canvas” with a real `create_canvas` tool call.
- The account is registered and the chat is open at `#newChat`.

- **Ask.** Set `#input` to `Build a canvas called Verify Board.`, dispatch
  `input`, click `#sendBtn`.
- **Read the transcript card.** Wait for `.canvas-entry`. Its `strong` is
  `Verify Board`; `.canvas-entry-copy span` contains
  `canvases/verify-board.html`.
- **Check the drawer.** Click `[data-drawer="canvases"]`; wait for
  `.canvas-card .canvas-card-title` to read `Verify Board`. The row also shows
  the path, size and update time.
- **Open the page.** Click `#drawerClose`, wait for the drawer transition to
  settle (600 ms), then click `.canvas-entry-open`. Wait for `#canvasViewer` to
  be visible. `#canvasViewerTitle` reads `Verify Board`,
  `#canvasFrame` has `src="/api/canvases/preview?id=verify-board"` and
  `sandbox="allow-scripts"`, and `#canvasOpenTab` points at the same URL.
- **Proof.** The helper screenshots the overlay and writes `canvas.html` beside
  `evidence.json` (the disposable data directory is deleted at teardown).
  `evidence.json` records the transcript title/meta, drawer card, viewer title,
  frame, sandbox, open-tab URL, canvas file name, and whether the copied HTML
  contains `default-src 'none'`. The copied `canvas.html` contains the
  `<title>Verify Board</title>` and the offline CSP meta tag.

## Gotchas

- The chat path needs a model provider. A fresh instance without one returns
  `503 model_not_configured`; use the helper’s stub or a configured provider.
- `.canvas-entry` is the transcript card; `.canvas-card` is the drawer button.
  Do not use them interchangeably.
- Opening a drawer starts a view transition. If `.canvas-card` is clicked while
  the transition is active, the drawer can sit above the viewer; close the
  drawer first or wait for the transition.
- The same title creates `verify-board-2.html`; assert the path, not just the
  title.
- External assets and network calls are blocked by design. A canvas that needs
  a CDN script or a remote image renders broken; that is not a regression.
- The preview route requires the session cookie. Do not fetch it directly and
  call that proof; open it through the app.
- Deleting the file removes one canvas from the drawer on the next open; the
  transcript card remains as a historical pointer. “Empty list” is only true
  when no other canvases exist.
- There is no public share link in this slice; a “copy link” test is out of
  scope.
- `#newChat` is the sidebar “新对话” button, used as the app-shell ready marker;
  the first conversation is already open when it appears.
