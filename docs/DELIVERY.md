# Delivery Status

Last verified: 2026-12-10 (Asia/Singapore)

## What this build is

nova 2.0 is a multi-account personal agent built on `pi-durable`. It keeps the
local-first product shape and adds the modules needed to run as a real product:
structured memory, skills and skill drafting, MCP, a policy engine, a sandbox
provider seam, seven IM channels, goals, a flight recorder, and event logging.

Accounts are isolated by shard: `data/auth.sqlite` holds only identity, and each
account owns `data/users/<id>/` with its own `nova.sqlite`, workspace, skills,
policy and channel bindings. The account model is specified in
[`MULTIUSER.md`](MULTIUSER.md).

## Verified in this environment

| Check | Result |
| --- | --- |
| `npm run typecheck` | passes |
| `npm test` | 332 tests pass: 7 usage-ledger rules (empty ledger sums to zeros, totals sum every counter, cost grouped by source and model and sorted, `recent` newest-first and capped, no mutation of the caller array), 9 bot-store rules (default naming, bounded fields, hex-only colour, model pairing), 6 persona-profile rules (`replace` drops the built-in identity, `append` keeps the safety invariants, blocks render identity → soul → agents → tools, an unbound chat has no profile block, a group chat lists its roster and names the current speaker, a single-bot chat has no roster section), 11 group-routing rules (leading-only `@name`, longest-name match, case-insensitive, CJK names, `@Sablex` never matches `@Sable`, mid-sentence `@` leaves the speaker alone), 9 canvas rules (fragment wrapping, the policy injected once, title escaping, readable and CJK slugs, no-overwrite suffixing, title parsing and ordering, traversal rejection, size cap, empty folder) and 19 channel-probe checks plus 2 channel-agent routing checks (a chosen bot is applied before the ask, a stale id is skipped rather than blocking the reply) |
| `node scripts/test-migrate.mjs` | 19 checks pass: a legacy database whose rows live only in the `-wal` sidecar is checkpointed before the rename, the sidecar is removed, rows, revisions and the `record` JSON survive with the new kind, desktop data is copied not moved, and a second run refuses to overwrite |
| `node scripts/test-adopt.mjs` | 12 checks pass on a real server: a pre-multi-user database and workspace are adopted by the first account, its memory and files are visible there, and a second account sees neither |
| `npm run demo` | 15 steps pass on a throwaway instance with no model key |
| `node scripts/test-agent-loop.mjs` | 15 checks pass: the stub model's tool call writes memory, both turns reach the transcript, and the `afterRun` hook charges the run to the usage ledger with its conversation, `chat` source, model id, call count, real token count, and a summary that sums the same tokens |
| `src/handoffs/rules.test.ts` | 8 unit checks: the delegation contract (capability, receiver, self, depth cap, fan-out cap, read-only default, dedupe), and the channel-approved selection of a delegated receiver session |
| `node scripts/test-handoff.mjs` | 26 checks on a real server with a stub model: the receiver runs in its own session, the caller's tool result carries the summary and an entry id, the audit row records from/to, grant, depth, duration, tokens and the asking run, the transcript card settles `done` with the spend line, the ledger reports the spend under `handoff`, carries the asking run id and the handoff id, and a conversation without a bot cannot delegate |
| `node scripts/test-handoff-approval.mjs` | 6 checks: a delegated overwrite parks an approval, the row is tagged with the asking bot, deciding it from the caller's side releases the receiver, and the file is written |
| `node scripts/test-handoff-group.mjs` | 10 checks: a group host delegates with `ask_bot`, the card lands in that group's transcript, and the same bot gets a different receiver session per group |
| `node scripts/test-handoff-cancel.mjs` | 5 checks: aborting the caller aborts the receiver's session, the audit row settles `cancelled`, and no later "failed" card relabels the owner's decision |
| `node scripts/test-handoff-budget.mjs` | 11 checks: the token cap and the wall-clock cap both stop the handoff and name the budget in the audit row; a failed card still carries the receiver-session evidence link |
| `node scripts/test-handoff-queue.mjs` | 7 checks: two concurrent callers asking one bot are served serially (never two receiver turns in flight), both settle, and both share one session |
| `node scripts/test-handoff-grant.mjs` | 5 checks: a receiver's out-of-grant `run_command` is blocked by the guard, no approval is minted, and the handoff still settles |
| `node scripts/test-handoff-depth.mjs` | 8 checks: a granted chain reaches depth 2, a third hop is refused at depth 2, and the audit rows carry the derived depths |
| `node scripts/test-handoff-restart.mjs` | 9 checks: a backend killed mid-handoff settles the orphaned row as failed, aborts the resumed chain, and a fresh chat delegates on the same receiver session |
| `node scripts/test-upload.mjs` | 11 checks: a multipart drop lands in `uploads/<date>/`, reads back byte-for-byte, a binary drop is not echoed as text, and traversal or a missing path is refused |
| `node scripts/test-runtime.mjs` | 11 checks: the runtime file is external, a relative path is refused, an absolute path is saved and reported as restart-required while the live process keeps its booted path |
| `npm run spike:handoff` | 9 checks pass offline: a tool in one configured conversation submits into another configured conversation, awaits the committed answer, reads its text and usage, leaves the parent transcript unchanged, and the receiver's history survives a restart. This is the P4 precondition; see `docs/adr/001-handoff-target.md`. An unconfigured receiver answers `unanswered` with reason `no_model`, which is the rule P4 validation must reuse |
| `src/channels/manager.test.ts` | the single-token speaker label: a group reply prefixed `【Atlas】`, a direct reply unprefixed, and a blank speaker treated as absent |
| `node scripts/test-groups.mjs` | 30 checks pass after the bot service was extracted from `host.ts` into `host/bots.ts`, so the extraction changed no routing behaviour; the group also gets its shared workspace folder and the host prompt names it |
| `node scripts/test-memory-scope.mjs` | 22 checks pass on a real server: a bot-scoped memory written without a bot id is stamped with the bot the chat is bound to; the group-scoped one is stamped with the group; the drawer lists every scope for its owner; a scoped read as another bot does not see a bot's private memory; a group chat does not see a member's private memory; a chat with no bot widens a bot-scope write to `account` and reports it; a deleted bot's private memory stays invisible |
| CSRF ordering | a mutating admin call without a CSRF token is rejected with 403, proving the gate covers `/api/auth/*` and `/api/admin/*` rather than only the shard API |
| `node scripts/test-inbox.mjs` | 21 checks on a real server with a stub model: a `remember` tool call lands a pending proposal, the inbox shows it, `done` dismisses it without deleting it, a second proposal can be snoozed into the future, a snoozed item is not shown now, the heartbeat status reports its config, and a manual heartbeat fires once, writes one unread notification, then stays silent with `checked recently` |
| `node scripts/test-agent-loop.mjs` | 20 checks now cover the proposal boundary: the agent's memory is not knowledge yet, the proposal appears in `pending`, accepting it makes recall return the memory, and no pending copy remains |
| `node scripts/test-canvas.mjs` | 24 checks pass against a real server and a stub model: `create_canvas` writes `canvases/quarterly-board.html`, the list reads the document title, the file is an ordinary workspace file with the offline policy, the transcript gets an `app.canvas` card with path and title, the preview is HTML with `sandbox allow-scripts` and `default-src 'none'`, the page renders, a traversal id is 400, an unknown id is 404, deleting the file empties the list, and a second account sees neither the list nor the preview nor the file |
| `scripts/lib/nova-harness.mjs` | 12 HTTP integration suites share one disposable-server harness (temp dirs, OS-assigned port, env defaults, cookie jar, JSON call helper, check recorder, cleanup). The migration replaces 1,247 duplicated suite lines with 269 scenario lines plus a 173-line harness: **805 fewer tracked lines**, with each migrated suite still passing its scenario and checks (memory-scope, workspace, upload, multiuser, search, canvas, agent-loop, runtime, inbox, groups, handoff, handoff-grant). |
| `node scripts/test-live-model.mjs` | 8 checks pass against the Magpie gateway with `codearts/deepseek-v4.1-flash-1017`: two real turns answer, both sides persist in the timeline, and the transcript holds the assistant text. It skips unless the four `NOVA_LIVE_*` variables are set, so CI stays offline-safe. |
| `node scripts/test-live-tools.mjs` | 14 checks pass against the same real model: it calls `remember` and `edit_file`; the edit parks on a durable approval; the backend is SIGKILLed and restarted on the same data directory; the approval is decided in the new process; the resumed run writes the file, records the memory, stores a final answer, keeps the file tool result, settles the approval as `allowed`, and charges the ledger to `chat` with tokens. |
| Ops drill on the shared box (2026-12-09) | `eva`: baseline backup; seeded an account plus workspace and skill files; backup; `deploy/restore.sh` into a fresh directory (identity row, workspace and skills verified); live upgrade to the canvas release (health, `CANVAS_PRESENT`, accounts 1); `deploy/rollback-instabox.sh` (old code active, health, auth row and workspace intact); re-upgrade; baseline restore into a fresh data directory (accounts back to 0); `~/nova.prev` keeps the previous release. `test-backup` 21/21 and `test-canvas` 24/24 on the box itself. |
| Heartbeat unit tests | 8 checks: quiet hours wrap midnight, nothing-new silence, fire when something waits, budget stops, interval floor, disabled never fires, and the line summarises the counters |
| Memory scope unit tests | 17 checks: `account` is visible to every viewer including one with no identity, a bot memory is invisible to another bot, an ownerless bot/group/conversation memory is visible to nobody, scoping is the default, a scope filter and a viewer compose, and a write with no owner widens to `account` with `narrowed: true` |
| `node scripts/test-recovery.mjs` | 9 checks pass: SIGKILL, restart, sessions, conversations, memory and audit all survive without duplication |
| `node scripts/test-multiuser.mjs` | 81 checks pass, including per-shard databases, a memory edit that returns plain JSON after commit, routine creation, a member's own model profile that does not configure the admin, and admin-only audit |
| `node scripts/test-search.mjs` | 15 checks pass: a real model round-trip, then search finds the committed user and assistant messages, ANDs multiple words, and returns nothing from another account |
| `node scripts/test-workspace.mjs` | 62 checks pass: per-account listing, nested folders, exact reads, text, binary and non-ASCII-name downloads with attachment headers, create/update/rename/delete from the browser, literal content search scoped to a folder, CSRF required, 400 on traversal and absolute paths, 404 on a missing file, a rename never overwrites, a populated folder needs an explicit recursive delete, one account can neither read, download, overwrite, rename, delete nor search another workspace, and archiving a chat is reversible |
| `node scripts/test-ui.mjs` | 89 checks pass in headless Chrome: register, configure a model, ask the stub provider once, reload, mark the committed answer with the helpful vote, and read the vote back from `/api/feedback`, plus the drawers reachable from a compact 3-column icon grid plus the inbox from its header button, conversations sit above the nav and are visible without scrolling, each conversation row carries its bot or group identity and a rebind updates that row in the same interaction, nova branding, the sign-in card stays sharp while the workspace behind it blurs, the search drawer opens, the workspace drawer creates, saves (including the row size), searches, previews, offers a download link, uploads a dropped file into `uploads/<date>/` and references it in the composer, renames and deletes a file, the memory drawer writes a group-scoped memory when the chat is bound to that group, the canvas drawer lists a seeded canvas, opens it in an `allow-scripts` iframe pointed at the preview route and links to the same page in a new tab, a bot can be created and bound, the rail and topbar show it, the switcher lists both bots, all seven channels have a collapsed row, picking one opens its connect form with a "连接" button, a credential-doc link and a bot/group picker, the bot creator renders as create rather than edit with a 28-face grid, a 14-colour strip and a delegation toggle, and creating a bot starts its conversation, the member list shows presence and account age, a member row does not clip its meta line, the model panel offers provider presets and a wire-protocol picker, a generic OpenAI-compatible preset fills the wire, picking one fills the provider and base URL, local runtime presets fill a loopback URL, the memory settings panel offers vector, ranking and rerank selectors, the inbox drawer opens with its heartbeat status and check-now button, the audit trail renders readable action labels, a 360px phone drawer opens with a 3-column nav, no overflowing labels and the conversation list visible, bot rows render real SVG faces and a group row stacks its members, the desktop shell hides the sidebar brand and draws one 44px titlebar row carrying custom minimize/maximize/close controls outside the drag region, its group switch tiles clear their label, the archive control has no browser-default border, a short 1266×620 desktop keeps the chat list, nav, footer and composer on screen with 40px bot rows, and no uncaught page errors |
| `node scripts/test-feedback.mjs` | 30 checks on a real server with a stub provider and a real local sink: a vote targets a committed assistant entry, the same request id returns the original row, a reused id cannot change its value, a stale version is 409, a user entry is 400, the local trace id and generation task are recorded, the sink receives the trace id and a numeric score but no answer text, the bearer token and idempotency key are sent, the account reports the export as sent, and a second account sees neither the vote nor the conversation |
| `npm run eval` | 19/20 suites pass with 380 checks and 58/58 critical assertions; `backup` is skipped on Windows because its script is POSIX. The report records manifest and suite SHA-256 hashes, per-suite durations, parsed check counts, required assertion status, retry attempts and failure names in `.nova-verify-evidence/eval.json` |
| `node scripts/test-generic-provider.mjs` | 4 checks: a fresh server registers, saves a custom `openai` provider with an arbitrary loopback base URL and key, opens a conversation, and gets the stub provider's answer. This is the non-Magpie bring-your-own-API path. |
| `npm run test:ui` + `npm run test:workspace` + `npm run test:canvas` + `npm run test:memory-scope` | 4 mapped journeys pass on a disposable instance with a loopback stub model: workspace (create/save/search/preview/drop upload), canvas (transcript card/drawer/sandboxed viewer/copied HTML policy), chat (committed entry, reload persistence, API transcript), memory (owner add, `scope=account`, `pending=false`). `test:ui` drives them in headless Chrome; the HTTP suites assert the same paths over the API. |
| `node scripts/test-groups.mjs` | 30 checks pass on a real server with a scripted provider: two bots and a group are created, the chat binds to the group and defaults to its default speaker, an `@name` prefix selects that member for the next turn, the mention is stripped before the prompt reaches the model, the group roster reaches the model, the transcript stores the stripped text, the routing fact and the new active speaker persist across reloads, and after a mention the next unmentioned turn goes back to the host, deleting a member repairs the roster and the default speaker, deleting the last member removes the group and clears its chat binding, and another account gets 404 binding to this group |
| Admin panel | the member list shows display name, role, last sign-in, session count and creation date; the audit trail maps raw actions such as `login_failed` and `legacy_data_adopted` to readable labels and resolves actor/target ids to usernames |
| `npm run screenshots` | regenerates `docs/screenshots/memory.png`, `goals.png`, `workspace.png`, `canvas.png`, `bots.png`, `bot-create.png`, `mobile.png`, `group.png`, `channels.png` and `admin.png` from a seeded instance; the bot capture seeds Sable and Atlas and binds the open chat, the creator capture drafts a name, glyph and colour in the real panel, the group capture binds a `Desk` group and drafts an `@Atlas` mention with both member chips visible, the canvas capture seeds a release board and opens it in the sandboxed viewer, the phone capture opens the 390px drawer, the channel capture opens one real credential form, and the admin capture seeds a second account so the member list and resolved audit trail are real; skips cleanly when Chrome is absent |
| Bot profiles over HTTP | `POST /api/bots` → `GET /api/bootstrap.bots` → `PUT /api/conversations/:id/bot`; the conversation summary now carries `bot {id, name, color, avatarEmoji}`, so the rail and topbar survive a reload without a second lookup |
| Group chat over HTTP | `POST /api/groups` creates a group of 2–8 of the account's bots; `PUT /api/conversations/:id/group` binds a chat and switches the speaker in the same transaction; a leading `@name` in `POST /api/conversations/:id/messages` reroutes the speaker, and the conversation summary carries `group {id, name, memberCount}` |
| Channel credential probe | `POST /api/channels/:id/probe` validates the unsaved form (a masked `***` keeps the stored secret) and returns `{ok, identity?, error?}` without starting the long-lived connection; 19 unit tests cover the seven adapters |
| `node --check web/app.js` | passes |
| Server boot with `NOVA_SANDBOX=none` and channels disabled | passes |
| Cold boot on a fresh data dir | `/api/bootstrap` exposes `memoryVectors` and `memory.stats`; all seven channels report `disabled`; `/api/sandbox` reports `none` with `isolated: false`; policy has 15 rules |
| `/api/health`, `/api/bootstrap`, `/api/channels`, `/api/memory`, `/api/policy`, `/api/events/log` | return expected payloads |
| One real model round-trip | answered `收到` |
| Memory `confidence: 95` | stored as `0.95` |
| Channel owner isolation | 3 tests: per-channel binding, configured owner wins, legacy owner ignored |
| Sandbox `local` | stripped `OPENAI_API_KEY`, blocked `../..`, killed on timeout |
| Conversation index reconciliation | removed stale ids after the underlying conversations were deleted |
| Invalid policy update | rejected with HTTP 400; existing 15 rules unchanged |
| SQLite integrity check | `ok` |
| Goal lifecycle over HTTP | create → check criterion → add evidence → pause → delete, each returning serializable JSON |
| Goal update response after commit | fixed: the returned value is deep-copied inside the transaction so a released overlay is never serialized |
| Goal markers in the transcript | `app.goal` entries are written in the same commit as the goal document on create and on status change, from both the tool path and the HTTP path; verified over HTTP (2 markers) and by a real model tool call (1 marker) |
| Goal card rendering | headless Chrome (158) loaded the web client against a seeded goal and found two `.goal-entry` cards: `Rendered goal / 进行中` and `Rendered goal / 已完成 · Card check` |
| Flight Recorder timeline | real round-trip produced `user: 1, assistant: 1`; both items report `forkable: true` |
| Fork at an entry | `POST /api/conversations/1/fork` created conversation `20` titled `分叉测试` |
| Skill Forge round-trip | `forge-skill` → draft `pending` → `approve` → appears in `/api/skills` with a written `SKILL.md` |
| Sandbox providers | `microsandbox` verified live (Linux 6.12 microVM, bind mount, timeout kill, network deny); `opensandbox` verified live below |
| `opensandbox` on a real control plane | `deploy/install-opensandbox.sh` stood up the server on the box (loopback `127.0.0.1:18080`, own user unit, `allowed_host_paths` limited to the nova workspace). `npm run test:sandbox` then passed 5/5: probe reached the control plane, a command exited 0, an uploaded file was readable inside the container, an uploaded write came back byte-for-byte, and a file written at `/workspace/from-sandbox.txt` appeared in the host workspace. Re-run after a full machine cold boot: 5/5 |
| `npm run test:agent` | 8 checks pass with a stub OpenAI-compatible stream: the first turn asks for a `remember` tool call, the harness commits it, the memory keeps its tag, and the transcript holds both the user and assistant turns. This is the only check that covers the tool-call path |
| `npm run test:channels` on the server | `NOVA_CHANNEL_PROBE_LIVE=1` passes 17/17: Telegram, Discord, Feishu, DingTalk and QQ each reach their real platform and come back with that platform's own credential rejection in 0.1–2.2 s, and WhatsApp/WeChat answer "not linked yet" instead of throwing |
| `npm run test:telegram` | 9 checks pass on the Linux box: a local Bot API stand-in long-polls, the real `grammy` adapter receives the update, the sender is claimed as the channel owner, an agent turn runs against a stub model, and the answer is sent back to the same chat. This is the only automated proof of an inbound message becoming an outbound reply. The adapter now accepts `apiRoot`, so a self-hosted Bot API server works too |
| Cold boot on the managed box | after `instabox start eva`, `uptime -p` read `0 minutes` while `nova.service` and `opensandbox.service` were both `active`; `/api/health` and the sandbox control plane both answered. The platform stops the VM on `systemctl reboot`, so the restart itself has to come from `instabox start` |
| Memory vector index | 4 seeded items indexed into `data/memory-vectors.sqlite`; typo query `deploymnt pipelin` rescued by vector similarity; direct CJK keyword still ranks first; unrelated query returns nothing |
| Memory supersede | `supersedes` expires the old item (`validUntil`, revision bumped) without deleting it; the old item drops out of ranking and the replacement ranks |
| Memory recall fixture | `scripts/bench-memory.mjs`: 40 curated memories + synthetic distractors up to 2,000 items, 73 queries; at 40 items keyword-only 82.2% top-1 / 86.3% top-3, hybrid 83.6% top-1 / 87.7% top-3, RRF 79.5% top-1 / 87.7% top-3; MRR@5, NDCG@5, per-query latency and one-time index build time are reported per scale |
| Hybrid ordering invariant | unit test: a 0.99-cosine fuzzy match never outranks a literal keyword hit, but still rescues a typo when no keyword matches; hybrid confidence is applied once |
| `npm run test:codemode` | 7 checks pass on a real stdio MCP echo server: the model calls `codemode`, the script calls `mcp_tools` once and `mcp_call` three times (object arguments plus the legacy JSON-string form), the script returns all results, and the committed tool result and Flight Recorder show the call |
| Memory drawer | headless Chrome verified the summary line (mode + counts), expired card with strikethrough and `已过期`, `v2` revision badge, and no focus outline on the drawer heading |
| `node scripts/test-memory-mode.mjs` | 10 checks pass: admin reads the initial vectors mode, saves `lexical` + `rrf`, the idle shard reopens with the vector index enabled and `ranking=rrf`, switches back to `off`, and the audit row records `memory_config` |
| Agent memory round-trip | real model called `remember` (procedure, tags) then `recall` on the next turn and returned the three stored steps; both tool calls appear in the timeline |
| Channel hardening | DingTalk token moved to `api.dingtalk.com/v1.0/oauth2/accessToken` with legacy fallback; QQ passive-reply context persisted with a 5-minute window; WhatsApp history-sync replay guarded and backoff jittered; `sendTest` starts stopped adapters and enforces `enabled` |
| Channel test-send guard | unit test: a disabled channel is rejected before an adapter is created |
| Channel attachments | file in/out on Telegram, Discord, Feishu, DingTalk, QQ and WhatsApp; sanitized names, 20 MB cap, five files per message, outbox archived after send |
| Desktop installer | rebuilt with `go tool mygo build` against the current web client and backend; `nova.exe` launches, `/api/health` answers `ok`, and the live window shows one 44px page-drawn title row (robot mark, custom minimize/maximize/close), the bot rail, the conversation list above the nav, and the composer. The custom controls were clicked in the live webview: maximize toggled the restored state and its icon, and minimize became `IsIconic=true`. On this 125% laptop the saved 1280×820 window was larger than the work area; startup now clamps it to 1196×621 DIPs and re-centers it, fully on screen. `desktop.png` shows the same shell in the seeded capture. |
| Desktop short-height layout | at a 1266×620 viewport, the conversation list keeps ≥64px, bot rows stay 40px (no flex shrink), the nav and footer stay on screen, and the composer is visible; 82 UI checks pass |
| Desktop dependency closure | the installer now carries all 249 installed production packages (237 package trees, 345 MB unbundled) from the lockfile via `desktop/copy-prod-modules.mjs`, instead of the four hand-picked modules that left pi-ai's lazy provider SDKs (`openai`, `partial-json`) and every channel SDK outside the package. Evidence: a copy of the built `windows-amd64` directory under the OS temp folder, with no repository parent, launches and answers `/api/health` 200; an isolated copy of the bundled backend registers, creates a conversation and gets `SIM_OK` from a stub OpenAI-compatible endpoint using the bundled SDK. `npm run test:desktop-bundle` asserts the 249 packages and key provider/channel modules are present. Installer is 57 MB (exe 11.5 MB). |

## Not verified here

- A live inbound and outbound message on any IM platform. Credentials and
  external accounts were not available. Each adapter is now proven to reach its
  platform and be answered by it (see `test:channels` above), but the round trip
  of a real message — webhook or long-poll in, reply out — still needs one bot
  token or app credential per platform.
- WeChat iLink session behavior over several days.
- WhatsApp ban behavior. Use a dedicated number.
- A live attachment round-trip on any IM platform. The adapters follow each
  platform's documented upload and download APIs, but no real tenant or bot was
  available.
- A hosted provider in CI or on the box. The real-model path was verified on
  2026-12-09 through the local Magpie gateway; the `test:live*` scripts skip
  unless the four `NOVA_LIVE_*` variables are set, and those values are not
  committed. `eva` itself has no provider configured, so its account routes
  answer `503 model_not_configured` until one is added.

## Data state

The database has been returned to a clean state:

- one conversation (`Home`)
- no entries or tasks
- no memory items
- no skills
- policy file with the 15 default rules
- all channels disabled and unconfigured

Test artifacts were removed. `data/policy.json` is the only authored runtime
file that remains, because it is the default policy.

The shared box `eva` runs the canvas release with zero accounts. `~/nova.prev`
holds the previous release for `deploy/rollback-instabox.sh`; `~/nova-backups`
holds the baseline and drill archives; the drill data directories were removed
after the restore check.

## How to run

```powershell
cd path\to\nova
npm run typecheck
npm test
npm start
```

Then open `http://127.0.0.1:4317`.

For a first channel:

1. Open the channels drawer and pick a channel row; it expands in place.
2. Configure Telegram or Discord first; they are the simplest credential flows.
3. Press "连接": nova makes one authenticated call before it saves and starts
   polling. A rejected credential shows the provider's error instead of a green
   connected badge.
4. Send one message from your account. That sender becomes the owner of that
   channel only.
5. Use the test-send field to confirm outbound delivery.

## What to do next

0. P0 is closed: `server.ts` is 215 lines and delegates to 11 route modules,
   `host.ts` carries the Harness and delegates bots/groups to `host/bots.ts`,
   `api/types.ts` is the shared wire contract, the usage ledger is recorded per
   run, CI runs the durable integration checks, and the handoff precondition is
   proven (`docs/adr/001-handoff-target.md`). P1 starts from here.
1. Live-test each channel you actually intend to use, one at a time.
2. The memlog long-term-memory engine is integrated as an opt-in backend
   (`memoryBackend: "auto"` + `memlogBinary` in `nova.config.json`): accepted
   memories mirror into memlog's append-only L2, recall is ranked by memlog's
   BM25 index, and forget/supersede map to `retract`/`--supersedes`. Every
   call is best-effort and recall degrades to the built-in ranker when memlog
   is unavailable. Add an embedding provider and `sqlite-vec` behind the
   existing memory ranking before adding Mem0 or another external memory
   service.
3. Add a real isolation provider only when a concrete task needs it. Do not
   describe `local` as a sandbox in the product UI.
4. Run `npm run demo` and keep its output as the reproducible baseline.
5. Put a provider key in the admin panel (or on `eva`) and repeat one real
   model turn there, so the deployed instance leaves the `503
   model_not_configured` setup state. The real-model path itself is already
   proven locally (`test:live` 8/8, `test:live:tools` 14/14).
6. Record a demo of the three differentiators: a goal that refuses to finish
   with an unchecked criterion, a fork from the recorder, and a skill draft that
   stays inert until approved.
