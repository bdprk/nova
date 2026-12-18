# nova 2.0 Roadmap

This document defines what "product-ready" means for nova and the order in which
the remaining work lands. It is the reference for scope decisions: anything not
listed here is out of scope until it earns a place.

## Product statement

nova is a local-first personal agent that serves several accounts from one
process. It owns its SQLite state, runs on the operator's machine or a small VPS,
and reaches each account through a web client and seven chat platforms. Accounts
are isolated by shard, not by a tenant column: see
[`MULTIUSER.md`](MULTIUSER.md).

Non-goals for v1.0:

- Shared workspaces between accounts, role-based sharing, billing.
- Smart-home integrations.
- A hosted model gateway. nova reuses pi config or provider environment keys.
- A second agent runtime. pi-durable stays the only orchestrator.

## What ships in v1.0

| Area | v1.0 behaviour |
| --- | --- |
| Runtime | pi-durable harness, durable conversations, compaction, approvals, reminders, routines |
| Memory | Structured memory items with kind, scope, confidence, revision, expiry, supersede history, and hybrid keyword + vector ranking; legacy `facts` migrated on open |
| Skills | `SKILL.md` registry under `data/skills`, list/load/create/delete tools, web UI management, Skill Forge drafts with human approval |
| Goals | Durable multi-turn delegation with objective, completion criteria, turn/minute budget, evidence, and a UI that blocks premature completion |
| Flight Recorder | Timeline over committed entries, fork from any message, distil a transcript into a skill draft |
| MCP | `@earendil-works/pi-mcp` client for stdio and Streamable HTTP servers, manifest at `data/mcp/servers.json`, status and tools API |
| Policy | First-match rule engine at `data/policy.json`, evaluated by sandbox command execution and exposed through the API |
| Sandbox | `none` by default; `microsandbox` microVM (Windows/desktop), `opensandbox` remote container (VPS), or `local` host runner; deny-by-default network, durable approval before `run_command`, no host fallback |
| Channels | Feishu, Telegram, Discord, DingTalk, QQ, WeChat (iLink), WhatsApp; text in/out, file in/out on every channel except WeChat, per-channel config, owner lock, dedupe, chunking, QR onboarding for WeChat and WhatsApp |
| Observability | JSONL event log under `data/logs`, recent-event API, host lifecycle and memory/channel events |
| UI | Memory with kinds and scopes, channels drawer with QR and test send, skills and draft review, goals drawer, flight recorder drawer, workspace browser, canvas drawer with a sandboxed preview, MCP status in settings |
| Accounts | Registration, login, sessions, CSRF, per-IP and per-account throttling, admin role, disable and kick, shard-per-account storage, per-account persona and name |

## Milestones

### M1 — Core integration (current)

- Managers own their own state: skills, MCP, policy, sandbox, channels, events.
- `AgentHost.open()` wires every manager and every extension.
- `ensureDocs`, memory migration, and channel links are durable.
- Startup and shutdown are ordered and failure-tolerant.

Exit criteria: `npm run typecheck` passes; `/api/health` and `/api/bootstrap`
return the new fields; the web client renders memory, channels, and skills.

### M2 — Channel hardening

- Live smoke test each channel with real credentials.
- Reconnect/backoff verification for Telegram, Discord, DingTalk, QQ, WeChat,
  WhatsApp.
- **Done**: per-chat inbound rate limiting (burst 6, 20/min refill) with a
  single notice per ten minutes, on top of 30-minute message deduplication.
- **Done**: attachment send/receive for Telegram, Discord, Feishu, DingTalk, QQ,
  and WhatsApp. WeChat (iLink) stays text-only until its media upload contract
  is published or validated against a live tenant.

Exit criteria: a message sent from each platform produces one agent run and one
reply, and a restart does not duplicate or drop messages.

### M3 — Memory quality (done)

- **Done**: `EmbeddingProvider` interface with two implementations: an offline
  feature-hashing provider (word terms, ASCII trigrams, CJK characters, L2
  normalized) and an OpenAI-compatible remote provider that fails soft to
  keyword ranking.
- **Done**: a separate `data/memory-vectors.sqlite` index keyed by memory id and
  provider hash. Vectors are brute-force cosine ranked in memory (cap 5,000,
  batch 32). `sqlite-vec` was evaluated and rejected for now: it is pre-1.0 and
  not installed, and the vector count is small enough that an in-process scan is
  faster than a loadable extension.
- **Done**: hybrid score = keyword (authoritative) + up to 12 points from cosine
  similarity at ≥0.35, which rescues keyword misses without outranking a direct
  keyword hit.
- **Done**: contradiction handling via `supersedes`: the older item gets
  `validUntil`, keeps its content and revision for audit, and drops out of
  ranking.
- **Done**: expiry and revision surfaced in the memory drawer (strikethrough,
  `已过期`, `v{n}`), plus a summary line that reports keyword vs hybrid mode.

Exit criteria: vector smoke script passes (index, typo rescue, CJK ordering,
supersede, expiry) and the agent can `remember` then `recall` across turns with
a real model.

- **Done**: recall fixture. `scripts/bench-memory.mjs` runs 40 curated memories
  against 73 queries (English, CJK, paraphrase, typo, tag-only, distractors),
  then repeats the run with synthetic distractors at 200, 500, 1,000 and 2,000
  items. It reports top-1, top-3, MRR@5, NDCG@5 and latency for keyword-only,
  hybrid and RRF ranking at each scale. It also caught a real ordering bug:
  vector scores used to be added on top of keyword scores, so a fuzzy match
  could outrank an exact one. Keyword hits are now a hard tier and vectors only
  rescue keyword misses; hybrid remains the best top-1 at every measured scale,
  while RRF keeps the same top-3 but loses top-1. An optional remote reranker
  can reorder the top 10–50 candidates without changing the default; set
  `NOVA_RERANK_BASE_URL` and `NOVA_RERANK_MODEL` to add that row.

Note on full-text search: FTS5 was evaluated and deliberately not adopted. A
`trigram` tokenizer cannot match two-character CJK terms, and a `LIKE`-based
fallback needs pre-segmentation maintained in a side table inside the same
transaction as every memory write. The existing ranker answers a query over
2,000 items in about 4 ms in the Windows benchmark (excluding the one-time
~0.3 s hash-vector build) and orders the adversarial CJK fixtures correctly,
so the added write-path complexity buys nothing yet. Revisit only if recall is
measured to be insufficient on a real corpus.

### M4 — Skills and MCP depth

- **Done**: skill validation. Frontmatter fields are typed and bounded instead
  of silently dropped (`name` ≤120, `description` ≤1000, ≤12 tags, ≤50 allowed
  tools, `enabled` must be a boolean or `"true"`/`"false"`), and `load_skill`
  compares `allowedTools` with the live registry so a skill that needs a tool
  this instance does not have says so in the turn.
- **Done**: Skill Forge turns a completed task into a draft `SKILL.md` for
  review; drafts are inert until approved.
- **Done**: tool-result size limit. `nova-guard` caps every result at 24,000
  characters of text in an `afterTool` hook, which covers MCP servers and any
  other third-party tool, not just the built-ins.
- **Done**: per-tool policy rules. The same hook evaluates the first-match rule
  list before every call, including MCP and skill tools, fails closed when a rule
  cannot be evaluated, and refuses `ask` for tools with no interactive gate.
- **Done**: MCP OAuth. A server that answers 401 is marked `needsSignIn`; the
  settings drawer opens the authorization URL and accepts the pasted redirect
  URL, tokens are stored per account under `data/users/<id>/mcp/oauth/`, and a
  file lock keeps two processes from rotating the same refresh token.
- **Done**: MCP Code Mode. pi-durable's `codemode` extension runs model-written
  JavaScript in a QuickJS WASI sandbox; scripts call the conversation's tools,
  including `mcp_call` with object arguments, and pi-durable replays finished
  nested calls after a restart. `npm run test:codemode` drives the real stdio
  echo server end to end.

Exit criteria: one filesystem MCP server and one HTTP MCP server work end to end;
a skill created in the UI is loaded by the agent in the next run.

### M5 — Isolation and operations

- **Done**: `microsandbox` provider (hardware-isolated microVM, verified on
  Windows) and `opensandbox` provider (remote container on a VPS control plane)
  behind the existing `SandboxProvider` interface. Four modes: `none`, `local`,
  `microsandbox`, `opensandbox`; deny-by-default network; no host fallback.
- **Done**: `POST /api/sandbox/probe` for reachability, surfaced in the
  settings drawer.
- **Done**: `deploy/backup.sh` snapshots `auth.sqlite` and every account shard
  with `VACUUM INTO`, archiving each shard's workspace beside its database.
- **Done**: JSONL event log rotates at 10 MB and keeps 14 archives
  (`src/observability/event-log.test.ts`).
- **Done**: crash recovery is verified by `scripts/test-recovery.mjs`, which
  SIGKILLs the server mid-run and checks that sessions, conversations, memory,
  and the audit trail all survive a restart without duplication.

Exit criteria: commands run inside a microVM when configured, and the host
runner is never silently used as a fallback.

### M6 — Product surface

- **Done**: first-run model setup. A fresh install with no key boots, the admin
  fills in provider, model and API key in the settings drawer, and the value is
  stored in `auth.sqlite` so it survives a restart. `/api/bootstrap` answers
  `503 model_not_configured` until that happens, so the browser shows a setup
  card instead of an empty workspace.
- **Done**: per-account persona. Each account names its agent and writes its
  own standing instructions in the settings drawer; the values live in the
  shard's `persona.json` and apply on the next message.
- **Done**: onboarding. An empty workspace shows a "connect a chat channel"
  button that opens the channels drawer; it disappears once a channel is
  enabled or the user dismisses it.
- **Done**: installable PWA (manifest plus app-shell service worker; API and
  SSE responses are never cached).
- **Done**: desktop build refreshed from the current web client and backend
  (`desktop/sync-app.ps1` + `go tool mygo build`).
- **Done**: transcript search. `GET /api/search?q=` scans every conversation in
  the account newest-first, returns user and assistant hits with excerpts, and
  the search drawer jumps to the message and highlights it. `Ctrl+K` opens the
  drawer; multiple words are ANDed and quoted phrases match literally.
- **Done**: `npm run demo` walks fifteen product surfaces on a throwaway
  instance without a model key.
- **Done**: workspace browser. The drawer lists one directory at a time,
  previews text files, and is guarded by the same containment module as the
  agent's file tools; a traversal is a 400 and a missing file is a 404. Files
  can be created, edited, renamed and deleted from the drawer, so a user can
  write a note the agent reads on its next turn. A rename refuses to overwrite
  an existing path, and a populated folder needs an explicit recursive delete.
- **Done**: workspace content search. `GET /api/workspace/search` and the
  agent's `search_files` tool share one bounded walker, so the drawer and the
  agent see the same matches; a search is scoped to the current folder and
  cannot leave the workspace.
- **Done**: Markdown preview. Opening a `.md` file renders it with the same
  renderer the transcript uses, with a one-click switch back to the source.
- **Done**: drawer transitions are guarded. A fast open/close used to start a
  second view transition while the first still owned the `drawer-origin` name,
  which Chrome rejects; a lock now falls back to the CSS animation instead.

Exit criteria: a new user can install, configure one channel, and chat without
reading source code.

## Architecture

```
Browser / CLI / IM channels
          |
          v
  ChannelManager (dedupe, owner lock, chunking)
          |
          v
  AgentHost (one Harness, one SQLite file)
      |        |        |        |
   Memory    Skills    MCP    Policy/Sandbox
      |        |        |        |
      +--------+--------+--------+
               |
      Goals / Flight Recorder / Skill Forge
         (projections over committed state)
               |
          pi-durable extensions
               |
          pi-ai model providers
```

Invariants:

- One process writes the SQLite file.
- Secrets live in channel config or environment, never in the event log.
- Sandbox `local` is never described as isolation.
- Channels fail closed: an unconfigured or unverified channel does not answer.

### P1.6 memory auto-accept (done 2026-12-09)

A confidence threshold, not a toll booth:

- `NOVA_MEMORY_AUTO_ACCEPT` (0–1, default 0) — a proposal at or above it is
  accepted in the same commit and never enters the inbox; 0 keeps every proposal
  waiting for review.
- The rule is pure (`shouldAutoAccept`), so the extension and a test agree.

### P1.5 heartbeat (first slice, done 2026-12-09)

A proactive check that runs on its own cadence from the shard scheduler:

- `src/heartbeat.ts` is the whole rule, pure: quiet hours (wraps midnight), daily
  budget, "nothing new", "checked recently", and the decision to fire.
- `AgentHost.heartbeat()` gathers the numbers (due reminders, pending approvals,
  proposed memories, failed routines, today's spend) and, when the rule fires,
  writes exactly one unread notification. It starts no model run, so a quiet day
  costs nothing.
- `POST /api/heartbeat` runs the same decision manually, for the settings panel and
  for tests.
- Config: `NOVA_HEARTBEAT_ENABLED` (default true), `NOVA_HEARTBEAT_INTERVAL_MS`
  (30 min), `NOVA_QUIET_HOURS_START`/`END` (23/8), `NOVA_HEARTBEAT_BUDGET_USD`
  (0.30). Set start === end to disable quiet hours.

Verified by 8 unit checks on the pure rule and 4 HTTP checks in `test:inbox`: a
heartbeat fires when something waits, a second one immediately after stays silent
with the reason `checked recently`, and it writes one unread notification.

Remaining for this slice: the generated narrative brief and the "want me to do
this at 8 every day?" routine suggestion, which need the model and are next.

### P1.4 daily brief (first slice, done 2026-12-09)

`GET /api/inbox` also returns a `brief`, and the inbox drawer shows it as one
line above the rows:

- reminders due in the next 24 hours,
- active goals with progress,
- routines that ran in the last 24 hours,
- counts of pending approvals and proposed memories.

It is a projection over committed state with no model call, so opening the inbox
costs nothing. The generated narrative brief and the heartbeat that decides
whether anything is worth saying are the next slice; this one is the data the
heartbeat will read.

### P1.3b approvals from a phone (text fallback, done 2026-12-09)

An IM channel now answers the oldest pending approval for its conversation when
the message is exactly `y`/`yes`/`允许`/`同意` or `n`/`no`/`拒绝`/`不同意`. The web
UI is still the richer surface; this exists so a channel turn that is parked on an
approval is not a dead end away from the browser. Buttons on Telegram/Feishu/
Discord are the next step.

### P1.3 trust ladder (done 2026-12-09)

An approval now records how far the trust reaches, instead of a bare allow/deny:

- `once` — this call only.
- `session` — until the process exits; held in memory, never written to
  `policy.json`, so it cannot accumulate into an unexamined allowlist.
- `always` — a permanent rule in `policy.json`, tagged `approved by approval#<id>`,
  idempotent by tool. Withheld for `run_command`, `delete_skill` and `mcp_call`.

`GET /api/approvals` also returns the session allowlist so the UI can show what is
currently trusted. Verified by four policy tests: session allow outranks the rule
list, always-allow appends a tagged rule, it is idempotent, and a session grant
does not leak into a reloaded engine.
## P1.2 memory inbox and activity inbox (done 2026-12-09)

The second P1 slice: the assistant stops silently believing things, and the owner
gets one place that answers "what needs me".

- **A memory the assistant writes is a proposal.** It lands `pending`, is excluded
  from recall and from the drawer's knowledge list, and appears in the inbox for
  the owner to keep or reject. Anything the owner writes is accepted immediately.
  Accepting clears the flag in place, so the memory keeps its id and starts being
  recalled on the next turn; rejecting deletes it. This is the same split Skill
  Forge uses: the model proposes, a person enables.
- **The activity inbox is a projection.** `nova.inbox` stores only the owner's own
  decisions (`done`, `snoozed`); the list itself is derived from pending
  approvals, proposed memories, failed routines, stalled goals and unread
  reminders. A projection cannot drift from the store it summarizes, and it has no
  second writer to keep in sync.
- **One rail entry, not a dashboard.** A badge on the sidebar header carries the
  count; the drawer is a flat list of rows with done and snooze. That keeps the
  conversation the largest object on screen.
- Verified by 11 HTTP checks (`test:inbox`), 20 in the agent loop (the proposal
  boundary), 17 scope unit checks, and 53 UI checks including the inbox drawer.

## P1.2 preconditions

## Security: CSRF gate ordering (done 2026-12-09)

The mutating-request gate used to run *after* `handleAuthRoutes`, so a cross-site
form could reach `/api/auth/logout` and the admin routes. The gate now runs before
any handler, with `/api/auth/login` and `/api/auth/register` exempt because no
session exists yet to bind a token. Verified by an 80-check multi-account test that
expects a CSRF-less admin PATCH to answer 403.

## P0 groundwork (done 2026-12-08)

These were prerequisites for the multi-bot roadmap, not user-visible features.
Each was verified before it was called done.

- **Route split.** `server.ts` is 215 lines and delegates to eleven modules under
  `src/routes/`, in `routes/index.ts` dispatch order. The split moved code and
  changed no route.
- **Host split.** Bots and groups moved out of `host.ts` into `host/bots.ts`
  behind a narrow `BotServicePort`. `host.ts` keeps the Harness and the operation
  surface the routes call. The 22 group-routing checks still pass unchanged.
- **Shared wire types.** `src/api/types.ts` names every response body and SSE
  frame, so a future client imports the contract instead of re-deriving fields.
- **Per-run usage ledger.** `src/usage/` records one entry per answering run with
  its source, conversation, bot, model, tokens and cost. It is charged by an
  `afterRun` hook, not by each caller, so a new way to start a run cannot forget
  to report its spend. `GET /api/usage` returns both the session counters and the
  ledger, and the ledger streams over SSE.
- **Handoff precondition proven.** `scripts/spike-subconversation.mjs` shows a tool
  in one conversation submitting into another configured conversation and reading
  its committed answer, with the receiver's history surviving a restart. The
  finding — a receiver must be a configured bot, or it answers `no_model` — is
  recorded in `docs/adr/001-handoff-target.md`.
## P1.1 memory scoping (done 2026-12-09)

The first P1 slice, and the precondition for multi-bot products: one account now
has several bots and groups, so "shared across every conversation" was no longer
the only sensible scope.

- `MemoryScope` is `account | group | bot | conversation`. Every item carries the
  owner its scope needs (`conversationId`, `botId` or `groupId`), so isolation is
  a filter rather than a convention. The pre-multi-bot `global` scope migrates to
  `account` on open, idempotently.
- A recall resolves the viewer from the conversation's bot and group bindings at
  turn time, so switching a bot applies on the next message. A read failure
  degrades to account-only, never to a wider view.
- A write that names a narrower scope the current chat cannot supply widens to
  `account` and says so, because a memory nobody can see is worse than a shared
  one. The drawer resolves the owner from the binding instead of asking the user.
- Scoping is the default on the visibility filter, so a caller that forgets to opt
  out sees only `account` memory. The drawer opts out explicitly, because it is
  the owner looking at their own store.
- Verified by 14 unit checks and 22 HTTP checks (`test-memory-scope`). The HTTP
  suite caught two real bugs while it was written: the route dropped the scoping
  query parameters, and the list path skipped the visibility filter entirely.

- **CI.** `.github/workflows/ci.yml` now runs the tool-call loop and a second job
  with the multi-account, workspace, recovery, demo and handoff checks. They were
  manual-only before, so a refactor could break recovery without CI noticing.

## P4a delegation, faces and runtime (done 2026-12-09)

The multi-bot mainline, first slice: one bot can hand a self-contained task to
another and wait for the answer.

- **Bot sessions.** `nova.bot-sessions` maps a bot (per group context) to its own
  durable conversation. The session is created lazily with the receiver's model,
  so an account that never delegates pays nothing for it.
- **`ask_bot`.** The tool resolves the receiver by name, enforces delegation
  being enabled, queues per receiver, submits into that session, and returns a
  summary plus an entry id — not the child transcript. Read-only default,
  depth 2, fan-out 3.
- **Failed work reaches the inbox.** A failed delegation becomes an inbox row with a link back to the caller; a running or done one does not.
- **Audit and card.** `nova.handoffs` records from/to, grant, depth, caller run
  id and outcome; the caller's transcript gets `app.handoff` running → done.
  `GET /api/handoffs` lists them.
- **Approval deadlock solved.** A receiver's approval is tagged `viaBotId` and
  surfaces in the account-wide approval bar and inbox; deciding it releases the
  parked receiver. Proven by `scripts/test-handoff-approval.mjs`.
- **Cancellation.** Aborting the caller aborts the receiver's session and settles
  the audit row and card as `cancelled`; the cancel is written before the
  receiver stops, so a later aborted turn cannot overwrite the owner's decision.
- **Design system.** 28 SVG faces with eyes and per-shape colour replace the
  glyph field; the editor shows the grid, and the same renderer draws the rail,
  chat rows, group stacks and handoff cards.
- **Drops.** `POST /api/workspace/upload` plus a composer drop zone writes a file
  under `uploads/<date>/` and references its path in the message.
- **Operator runtime.** `~/.nova/runtime.json` (outside the data directory) holds
  the chosen data directory and workspace; the admin panel edits it and asks for
  a restart. The model panel accepts an arbitrary provider id and base URL, and
  chooses Anthropic/Google wire protocols by provider family.

## P4c canvases (done 2026-12-09)

The Grok Bot feature nova was missing: the agent can leave behind a small page
the owner keeps using, not only a transcript.

- **`create_canvas` / `list_canvases`.** A canvas is a self-contained HTML file
  under `canvases/` in the account's workspace. A fragment is wrapped in a
  document; a complete document keeps its markup. A second title gets `-2`
  rather than overwriting; editing an existing one still goes through the file
  approval gate.
- **The file is the canvas.** There is no metadata document: the title is the
  page's `<title>`, the id is the file stem, the list is a folder scan, and
  deleting the file in the workspace removes the canvas. Backup already covers
  the workspace.
- **A card, not a dump.** The tool commits one `app.canvas` entry; the HTML is
  never echoed into the transcript. The card carries title, description and
  path, with an open button.
- **A sandboxed preview.** `GET /api/canvases/preview?id=` serves the page with
  `sandbox allow-scripts` and `default-src 'none'; connect-src 'none'`. The
  document carries the same policy as a meta tag for direct file opens. The page
  gets an opaque origin, so it cannot read cookies, call the API, or reach the
  network.
- **A drawer and an overlay.** The ninth nav cell lists canvases as cards; the
  overlay fills the viewport, offers a new-tab link to the same route, and
  restores focus on close.

Verified by 9 unit checks, 24 checks in `npm run test:canvas`, and 6 browser
checks in `npm run test:ui`. The design and the deferred share link are in
[`CANVASES.md`](CANVASES.md).

Next for this surface: a public, revocable share token; a "turn this chat into
a canvas" action; and thumbnails only if a page can be rendered cheaply.

## P4d live model and operations drill (done 2026-12-09)

The two verification gaps that were not about IM channels are closed.

- **Real model, plain and tool paths.** `test:live` answered two turns on the
  Magpie gateway (8/8), and `test:live:tools` drove a real `edit_file` +
  `remember` turn (14/14): the edit parked on an approval, the backend was
  killed, a new process resumed the task on the same data directory, the
  approval was decided there, and the file, memory, transcript and ledger all
  came back.
- **Restore is a script, not a paragraph.** `deploy/restore.sh` restores the
  identity database, every shard database, each shard's workspace/skills/MCP/
  channels/vector state and the root tokens and policy, runs
  `PRAGMA integrity_check`, and refuses a non-empty target unless forced.
  `test:backup` now covers the restore path and passes 21/21 on the box.
- **Rollback is a release, not a rebuild.** The shared-box uploader moves the
  running release to `nova.prev` before unpacking, and
  `deploy/rollback-instabox.sh` swaps it back and waits for health.
- **The drill ran on `eva`:** baseline backup → seeded account/workspace/skill
  → backup → restore into a fresh directory → live upgrade → rollback →
  re-upgrade → baseline restore (accounts back to 0). `test:canvas` also passed
  24/24 on the box itself.

Remaining: configure a provider on the box (its account routes still answer
`503 model_not_configured`), and the live IM round trips.

## Risks

| Risk | Mitigation |
| --- | --- |
| WhatsApp unofficial client ban | Dedicated number, explicit risk notice, disabled by default |
| WeChat iLink protocol drift | QR onboarding verification, session-expired status, manual reconnect |
| QQ/DingTalk credential complexity | Clear field help, test-send endpoint, status errors surfaced in UI |
| Memory growth | Per-kind caps, expiry, UI deletion, backup before schema changes |
| MCP supply chain | Manifest review, per-server enable flag, policy `ask` for calls |
| Isolation regressions | Shard-per-account layout, cross-account ID tests returning 404, no shared agent tables |

## Verification

Each milestone closes with:

1. `npm run typecheck`.
2. `npm test` for memory ranking, policy rules, and channel ownership.
3. `npm run smoke` against the configured model.
4. A manual `/api/health`, `/api/bootstrap`, and one chat round-trip.
5. For channel work, one real inbound/outbound message per platform.
