# ADR 005 — The path to the data directory cannot live inside the data directory

- Status: accepted
- Date: 2026-12-09
- Tests: `src/runtime/settings.test.ts`, `scripts/test-runtime.mjs`

## Context

The person must be able to change `data/` and the workspace from Settings, not by
editing environment variables before launch. That is also what makes the app
handable to someone else: they self-host against their own folders and model
gateway.

Three forces collide:

1. **The desktop launcher injects `NOVA_DATA_DIR`** when it spawns the backend.
   If the environment always wins, the Settings choice can never take effect.
2. **The setting cannot be stored in `auth.sqlite`**, because pointing nova at a
   new data directory would leave the old database — and the setting — behind.
3. **A relative path is dangerous**: it resolves against whatever directory a
   supervisor happened to use, so a later launcher change silently moves every
   account table.

## Decision

1. **A small external file** `~/.nova/runtime.json` holds `dataDir` and
   `workspaceDir`. It is written atomically (temp then rename), and only
   absolute paths are accepted.
2. **It wins over the environment** for those two fields. A deliberate move must
   beat a launcher default, or the feature would not work in the desktop app.
3. **The save asks for a restart.** The running process has already opened the
   shard registry, SQLite handles and the workspace root; rewriting them under a
   live scheduler is not a safe operation.
4. **The desktop supervisor owns recovery.** It watches `runtime.json` and
   `config.env` and restarts the backend when either changes; after an
   unexpected child exit it brings the backend back with a bounded backoff.
   `POST /api/admin/restart` therefore means "exit on purpose", not "leave the
   window without a server".
5. **The model gateway is the operator's too.** The admin model panel accepts an
   arbitrary provider id, base URL and key, plus a wire dialect
   (`openai` / `anthropic` / `google`) for a gateway whose name does not reveal
   its protocol. The dialect is stored beside the model and read on every boot.

## Alternatives rejected

| Option | Why not |
| --- | --- |
| Store the paths in `auth.sqlite` | The setting must survive the move it causes; it cannot live in the directory being changed. |
| Always let the shell environment win | The desktop launcher sets it on every spawn, so Settings would be decorative. |
| Apply the new path in-process | The registry, SQLite handles and workspace root are already open; applying it live would half-move the app. |
| Auto-restart from inside Node | A process cannot portably restart itself; a supervisor or process manager must own that. |
| Guess the wire from the provider name | Self-hosted gateways can expose any dialect under any name; an explicit picker is honest. |

## Consequences

- A bad path is validated as absolute and writable-by-parent; the file is small
  enough to fix by hand.
- Changing the data directory means a different account store. The UI states
  that plainly; copying the old `auth.sqlite` and `users/` is the documented way
  to keep accounts.
- `NOVA_RUNTIME_SETTINGS_PATH` points the file at a temp location for tests, so
  a suite never reads the operator's real choice.
- The desktop backend now restarts after a crash, not only after a config edit.
  A stop during quit bumped a generation ticket, so a deliberate quit cannot be
  recovered into a zombie backend.

## Evidence

- `src/runtime/settings.test.ts` — 5 checks: absolute-only, blank is absent,
  corrupt degrades to defaults, atomic read-back, and an unusable target path is
  refused before anything is written.
- `scripts/test-runtime.mjs` — 11 checks on a real server: current paths, save,
  refusal of relative paths, the external file, and the restart-required answer.
- `go build` on `desktop/` and `node scripts/test-ui.mjs` (60 checks) prove the
  panel and the process wiring compile and render.