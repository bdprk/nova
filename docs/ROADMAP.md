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
| UI | Memory with kinds and scopes, channels drawer with QR and test send, skills and draft review, goals drawer, flight recorder drawer, workspace browser, MCP status in settings |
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
  against 40 queries (English, CJK, paraphrase, typo, tag-only, distractors)
  and reports top-1 and top-3 for keyword-only and hybrid ranking. It also
  caught a real ordering bug: vector scores used to be added on top of keyword
  scores, so a fuzzy match could outrank an exact one. Keyword hits are now a
  hard tier and vectors only rescue keyword misses; hybrid scores 90% top-1
  against 87.5% keyword-only on this fixture.

Note on full-text search: FTS5 was evaluated and deliberately not adopted. A
`trigram` tokenizer cannot match two-character CJK terms, and a `LIKE`-based
fallback needs pre-segmentation maintained in a side table inside the same
transaction as every memory write. The existing ranker answers 2,000 items in
about 2 ms and orders the adversarial CJK fixtures correctly, so the added
write-path complexity buys nothing yet. Revisit only if recall is measured to be
insufficient on a real corpus.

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
