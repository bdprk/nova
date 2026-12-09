# Canvases

A canvas is a small, self-contained HTML page the agent builds for its owner
and the owner keeps using. Grok Bot calls the same idea a microapp; nova calls
it a canvas because the stored object is a page, not a service.

This document records what the slice contains, why it is shaped this way, and
what it deliberately leaves out.

## The object

A canvas is an ordinary file under `canvases/` in the account's private
workspace:

```
data/users/<id>/workspace/canvases/
  quarterly-board.html
  trip-budget.html
```

There is no second metadata store. The file is the canvas:

- the title is its `<title>`;
- the id is its file stem;
- the list is a scan of the folder, newest first;
- the drawer and the transcript card both point at the same path;
- deleting the file in the workspace drawer removes it from the canvas list;
- the existing backup script already archives the workspace, so canvases are
  backed up with everything else.

This follows the same rule as the activity inbox: a projection over committed
state cannot drift from the state it summarizes.

## How the agent makes one

| Tool | What it does |
| --- | --- |
| `create_canvas` | Writes one new `canvases/<slug>.html` and commits an `app.canvas` transcript card. |
| `list_canvases` | Lists existing canvases with title, path, size and update time. |

`create_canvas` takes a title, the HTML, and an optional one-line description.
It accepts either a complete document or a fragment; a fragment is wrapped in a
document with a title and the policy below. A canvas is capped at 512 KB, so it
stays a page rather than an application bundle.

Creating never overwrites. A second canvas with the same title becomes
`sales-2.html`; editing in place is a normal workspace write, which means an
existing canvas goes through the same approval gate as any other existing file.
A failed run cannot silently replace yesterday's board.

The tool returns a short confirmation. The HTML is never echoed into the
transcript: the transcript gets a card with a title, a path and an **open**
button, and the page itself is one click away.

## Security model

A canvas is model-authored HTML. It is shown, not trusted.

- **The preview route needs a session.** `GET /api/canvases/preview?id=<id>` is
  behind the same auth gate as every other account route. It is not a public
  share link.
- **The page gets an opaque origin.** Both the response header
  (`Content-Security-Policy: sandbox allow-scripts; …`) and the iframe attribute
  (`sandbox="allow-scripts"`, without `allow-same-origin`) deny the page the
  app's origin. It cannot read cookies, local storage, the CSRF token, or the
  DOM of the app around it.
- **Every network destination is denied.** The policy is
  `default-src 'none'; connect-src 'none'`, with inline styles, inline scripts
  and `data:` images the only allowances. A canvas cannot call nova's API, load
  a CDN script, send a form, or beacon data out.
- **The same policy is in the document.** The stored HTML carries a CSP meta
  tag, so opening the file directly (outside the preview route) still blocks
  network access. The header is the authoritative copy; the meta tag is the
  second lock.
- **No framing, no popups, no top navigation.** `frame-src 'none'`,
  `form-action 'none'`, and a sandbox without `allow-popups` or
  `allow-top-navigation` keep the page inside its own box.
- **One account cannot see another's canvas.** The list, preview and underlying
  file are all resolved inside that account's shard; another account gets an
  empty list and a `404`.

The practical rule is in the tool description: do not put passwords, API keys,
tokens or private keys in a canvas. A canvas is readable by anyone who can read
the workspace.

## The UI

- **Canvas drawer.** A grid of cards: title, path, size, last update. A refresh
  button re-reads the folder; there is no background poll.
- **Preview overlay.** The page fills a neutral frame, with its title, a
  **new tab** link to the same preview route, and a close button. Escape closes
  it; focus returns to the card that opened it.
- **Transcript card.** `app.canvas` is a pointer, not a copy. It still says what
  was made and where it lived if the file is later moved or deleted.
- **No thumbnails.** Rendering every page to make a thumbnail would run N
  iframes for a drawer that is usually open for a few seconds. The list shows
  the title and path; the page itself is one click away.

## Limits in this slice

- **No public share link.** RokBot gives every canvas a private-by-default page
  with a revocable public URL. That is a real product feature, but it needs a
  token store, an unauthenticated route with its own rate limit, and an explicit
  "this is public" moment. It is deferred until those can be designed together.
- **No remote assets.** A chart library from a CDN, a web font, an image URL and
  a `fetch()` all fail by design. A canvas that needs data must have that data
  written into the page. This is what makes the preview safe and the page
  portable.
- **No bot computer.** A canvas is a page, not a VNC session or a screen
  takeover. Command execution remains the `SandboxProvider` seam.
- **Text editing stays in the workspace.** The drawer previews; it does not
  offer a canvas code editor. A person who wants to change the source opens the
  file in the workspace drawer, where the existing editor and approval rules
  apply.

## Verification

| Check | Result |
| --- | --- |
| `src/canvases/canvas.test.ts` | 9 unit checks: fragment wrapping, policy injection once, title escaping, readable/CJK slugs, no-overwrite suffixing, title parsing and ordering, traversal rejection, size cap, empty folder. |
| `npm run test:canvas` | 24 checks against a real server and a stub model: the tool writes the file, the list reads the title, the transcript gets a card, the preview has the sandbox policy, traversal is a 400, unknown is a 404, deleting the file empties the list, and a second account sees none of it. |
| `npm run test:ui` | 6 canvas checks in headless Chrome: the drawer lists a seeded canvas, the card opens the overlay, the frame points at the preview route, the sandbox is `allow-scripts` only, and the new-tab link is the same route. |
| `npm run typecheck` | passes. |

## Why this shape

The product pattern is Grok Bot's microapp: the agent does not only answer, it
leaves behind a small tool the owner can use after the conversation ends. The
implementation borrows the local-first part of
[`gawkbot`](https://github.com/najmuzzaman-mohammad/gawkbot) and
[`RokBot`](https://github.com/hongfaqiu/rokbot) — the page lives beside the
agent, not in a vendor cloud — and tightens the boundary: an opaque origin, a
deny-all network policy, and no share link until sharing has a revocation story.

What was not taken from those projects: per-bot cloud desktops, voice calls,
image generation, input suggestions and a template marketplace. They are
separate products, and none is a prerequisite for a canvas that works offline.