---
name: verify-nova
description: Launch nova in a disposable data directory with a local OpenAI-compatible stub, drive its real web UI through headless Chrome/CDP, and capture screenshot plus API/disk evidence for one user-facing feature. Use when a change needs a reproducible browser proof, before a release, or when a regression must be confirmed the way a user sees it.
---

# verify-nova

## Launch

`run` owns the whole lifecycle: it creates a temporary data directory, workspace,
PI directory and Chrome profile; starts a loopback OpenAI-compatible stub; boots
`src/server.ts` against it; registers the first account; drives one feature;
writes evidence; and tears the instance down.

```bash
node .cursor/skills/verify-nova/scripts/verify.mjs run --feature=workspace
node .cursor/skills/verify-nova/scripts/verify.mjs run --feature=canvas
node .cursor/skills/verify-nova/scripts/verify.mjs run --feature=chat
node .cursor/skills/verify-nova/scripts/verify.mjs run --feature=memory
```

Ready means `GET /api/health` returns `{ok:true,name:"nova"}` and the browser
reaches `#newChat`. `run` waits for both and fails with the server log if either
never happens. The helper never drives an instance it did not start.

To run nova by hand with the same shape, use a disposable directory and a
provider that answers; a fresh install with no provider returns
`503 model_not_configured` on account routes:

```bash
NOVA_PORT=4317 \
NOVA_DATA_DIR=/tmp/nova-verify-data \
NOVA_WORKSPACE=/tmp/nova-verify-workspace \
NOVA_CHANNELS_AUTOSTART=false \
NOVA_SANDBOX=none \
NOVA_MEMORY_VECTORS=off \
NOVA_PROVIDER=openai NOVA_MODEL=verify-stub \
NOVA_BASE_URL=http://127.0.0.1:3425/v1 NOVA_API_KEY=verify \
PI_AGENT_DIR=/tmp/nova-verify-pi \
npm start
```

Teardown is “kill the process you started and remove its four temporary
directories”. Never kill by process name.

## Doctor

```bash
node .cursor/skills/verify-nova/scripts/verify.mjs doctor --port=4317
```

Read-only. It checks Node >= 24, Chrome, `src/server.ts`, and the port:
- free: `instance: none` (a `run` will create an isolated one);
- serving nova: prints the health payload;
- serving another process: `port ... occupied by ... — not a nova instance`
  and exits non-zero.

If the port is owned by a service that is not nova, stop; do not drive it.

## Drive

The harness is headless Chrome over the DevTools protocol (the same approach as
`scripts/test-ui.mjs`), not Playwright. All interactions are stable ids/classes:

- **Register.** On a fresh data directory the helper posts the real
  `/api/auth/register` endpoint from the page, then reloads and waits for
  `#newChat`. A manual run uses `#authUsername`, `#authPassword`, `#authSubmit`.
- **Drawers.** Click `[data-drawer="workspace|canvases|memory|..."]`; the body is
  `#drawerBody`; close with `#drawerClose`.
- **Workspace.** `#wsNewName`, `#wsNewFile`, `#wsFileText`, `#wsFileSave`,
  `#wsSearchQuery`, `#wsSearchRun`, `[data-ws-open="<path>"]`, `.ws-preview`.
- **Canvas.** Send from `#input` with `#sendBtn`; wait for `.canvas-entry`, open
  `[data-drawer="canvases"]`, click `.canvas-card`, then assert `#canvasViewer`
  is visible and `#canvasFrame` has the preview `src` and `sandbox="allow-scripts"`.
- **Chat.** `#input` + `#sendBtn`; read `.message.assistant .prose`.
- **Memory.** `#memoryText`, `#memoryKind`, `#memoryScope`, `#memoryTags`,
  `#addMemory`; read `#memoryList .memory-card .memory-text`.

The full recipes and entry points are in [`features/`](features/README.md).
Start with the feature file, not this list.

## Evidence

Every run writes to
`.cursor/skills/verify-nova/artifacts/<timestamp>-<feature>/`:

- `screenshot.png` — the final user-visible state, with the drawer or canvas
  overlay open;
- `evidence.json` — feature, base URL, entry path, checks, and the disk effect;
- `console.log` — server output and uncaught page exceptions.

Proof standards:

- Drive the real UI, not an internal setter or a test-only endpoint.
- Capture the action and the resulting state, not only the final screen.
- Verify the side effect too: workspace content on disk, a canvas file under
  `canvases/`, or a memory row returned by `/api/memory`.
- The model is stubbed only at the OpenAI-compatible boundary. All nova tools,
  memory commits, approvals and filesystem writes are the real implementation.
- An uncaught page error fails the run. A screenshot alone is not proof.
- Do not weaken the journey to make it pass; report the unmet precondition in
  the feature file’s `Gotchas` instead.

## Cleanup

`run` kills only its own stub, server and Chrome processes and removes the
temporary data/workspace/PI/Chrome directories. Evidence lives outside that
temporary root and survives cleanup. Never delete `artifacts/` as part of
teardown; reruns add a new timestamped directory.

## Helpers

```bash
node .cursor/skills/verify-nova/scripts/verify.mjs doctor --port=4317
node .cursor/skills/verify-nova/scripts/verify.mjs run --feature=workspace
node .cursor/skills/verify-nova/scripts/verify.mjs run --feature=canvas
node .cursor/skills/verify-nova/scripts/verify.mjs run --feature=chat
node .cursor/skills/verify-nova/scripts/verify.mjs run --feature=memory
```

The helper is executable from the repo root and resolves `tsx`/`ws` from the
repo’s `node_modules`; no global install is needed.

## Known preconditions

- A fresh nova needs a model provider before account routes work. The helper
  supplies `NOVA_PROVIDER`, `NOVA_MODEL`, `NOVA_BASE_URL`, `NOVA_API_KEY` and a
  loopback stub; a manual instance without those is not testable.
- The workspace is per account under `data/users/<id>/workspace`; read the
  evidence from there, not from a shared root.
- Drawer transitions can drop an immediate second open. Wait for the first
  drawer body to render, as the helper does.
- The canvas preview requires the session cookie; open it through the app. The
  raw preview route is guarded with an opaque-origin CSP, so a direct fetch is
  not a user proof.
