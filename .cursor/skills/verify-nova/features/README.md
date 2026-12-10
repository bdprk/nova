# nova verification map

This directory is the maintained source for verifying nova’s user-facing
behavior. Read this index before driving the app, then use the matching feature
file as the recipe.

## Baseline preconditions

- Launch nova through `node .cursor/skills/verify-nova/scripts/verify.mjs run
  --feature=<feature>`. It creates a disposable data directory, workspace,
  PI directory, Chrome profile, and a loopback OpenAI-compatible stub.
- The first account is registered as `verify`; the fresh instance has one
  `Home` conversation.
- The helper supplies `NOVA_PROVIDER=openai`, `NOVA_MODEL=verify-stub`,
  `NOVA_BASE_URL=<stub>`, `NOVA_API_KEY=verify`. Without a provider, account
  routes answer `503 model_not_configured`.
- Never drive a nova instance that this run did not start. For manual work use
  a fresh `NOVA_DATA_DIR`, not the operator’s data directory.

## Driving conventions

- Start every recipe from the baseline state unless its preconditions say
  otherwise.
- Prefer stable ids and classes (`#wsNewName`, `.canvas-card`,
  `#canvasViewer`) over coordinates or tab order.
- Run browser actions through the helper’s CDP session. A raw
  `Runtime.evaluate` expression is acceptable when the helper has no command
  for a step; keep it in the feature file so the next run repeats it literally.
- Every proof writes under
  `.cursor/skills/verify-nova/artifacts/<timestamp>-<feature>/`.
- Restore scratch data after a mutation. Do not remove proof artifacts during
  cleanup.

## Proof and skip reporting

- Capture the user action and the resulting state, not only the final screen.
- UI proof includes a screenshot with the app identity visible and an
  `evidence.json` with the checked values.
- Mutation proof includes a read-only second view of the stored value (file on
  disk or `/api/memory`), not just the toast.
- Record the feature ID and entry point used with every artifact.
- Report an unreachable path with the attempted command and the unmet
  precondition. Do not report a skipped entry point as verified through a
  different path.

## Feature entry contract

Each feature file starts with an H1 title and one paragraph describing the
user-visible behavior. It then uses exactly four H2 sections in this order:

1. `Sub-features` lists short IDs with one line for each behavior.
2. `How to get to it (user POV)` lists every user entry point.
3. `Driving it with the CDP harness` starts with `Preconditions:` and pairs
   each user action with an exact helper command or CDP expression and an
   observable result.
4. `Gotchas` lists traps that can waste or invalidate a verification run.

Keep implementation details out of the map. Name only user paths, stable
handles, required state, commands, and observable proof.

## Features

- [Private workspace](./workspace.md) covers create, edit, search, preview,
  rename, delete, and upload.
- [Canvases](./canvas.md) covers agent-built pages, the transcript card, the
  drawer, and the sandboxed preview.
- [Chat and tool loop](./chat.md) covers sending, streaming, persistence,
  stopping, and approvals.
- [Memory](./memory.md) covers owner-added memory, agent proposals, scopes,
  export/import, and the inbox.
