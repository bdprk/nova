# HTTP Route Inventory

Complete inventory of the HTTP surface exposed by `src/server.ts`. Line numbers
are approximate after the multi-account rewrite; the route patterns and the
access column are authoritative.

## How routing works

`startServer` creates a single `node:http` server. Each request is parsed into a
`URL` and then dispatched:

| Stage | Behaviour |
| --- | --- |
| Static files | `GET` requests outside `/api/` are offered to `serveStatic`. |
| Auth routes | `/api/auth/*` and `/api/admin/*` go to `handleAuthRoutes`; login, register and `/api/health` are reachable without a session. |
| Session gate | Every other `/api/*` path needs a valid `nova_session` cookie, else `401`. |
| CSRF gate | A mutating request (`POST`/`PUT`/`PATCH`/`DELETE`) must echo `nova_csrf` in `X-Nova-CSRF` and pass the HMAC check, else `403`. |
| Shard dispatch | `registry.acquire(userId)` opens that account's `AgentHost`, then `handleApi` runs against it. |
| Fallback | Anything else returns `404 {"error":"Not found"}`. |

Inside `handleApi` a request is matched by a linear chain of `if` statements and
regular expressions. Unmatched API paths fall through to line 835 and throw
`HttpError(404, "Unknown API route")`. Errors are translated centrally at lines
858-865: `NotFoundError` becomes `404`, `HttpError` keeps its status, anything
else becomes `500`.

Path patterns below are written in colon form. The exact expressions matched in
code are:

```
/^\/api\/conversations\/([^/]+)(?:\/([^/]+))?$/     line 257
/^\/api\/memory\/([^/]+)$/                          line 430
/^\/api\/reminders\/([^/]+)\/cancel$/               line 467
/^\/api\/routines\/([^/]+)\/cancel$/                line 505
/^\/api\/approvals\/([^/]+)\/decision$/             line 517
/^\/api\/skills\/([^/]+)$/                          line 566
/^\/api\/mcp\/([^/]+)\/connect$/                    line 587
/^\/api\/mcp\/([^/]+)\/tools$/                      line 594
/^\/api\/goals\/([^/]+)(?:\/([^/]+))?$/             line 657
/^\/api\/skill-drafts\/([^/]+)(?:\/(approve|discard))?$/  line 707
/^\/api\/channels\/([^/]+)$/                        line 737
/^\/api\/channels\/([^/]+)\/(start|stop|qr|test)$/  line 746
```

Every id segment is passed through `decodeURIComponent` before use.

## Column key

- **Mutating** — the request method is `POST`, `PUT`, `PATCH` or `DELETE`, per the
  usual HTTP convention. Most of these persist a change; a few (`POST
  /api/sandbox/probe`, `POST /api/mcp/:name/connect`) trigger an action instead.
- **URL id** — the route reads a resource identifier out of the path.
- **SSE** — the response is a `text/event-stream` opened by `sseStart` (line 101).
- **Access** — `public` means the handler touches no account-scoped data; `account` means it reads or writes data belonging to the authenticated account.

## API routes

| # | Method | Path pattern | Line | Mutating | Host method(s) | URL id | SSE | Access |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | GET | `/api/health` | 168 | no | `host.sandbox.status()`, `host.setup` | no | no | public |
| 2 | GET | `/api/bootstrap` | 192 | no | `host.listChats`, `host.memory`, `host.reminders`, `host.routines`, `host.approvals`, `host.notifications`, `host.usage`, `host.channelLinks`, `host.goals`, `host.skillDrafts`, `host.skills.list`, `host.channels.getStatuses`, `host.mcp.getStatuses`, `host.policy.getConfig`, `host.memorySearch.status` | no | no | account |
| 3 | GET | `/api/conversations` | 245 | no | `host.listChats` | no | no | account |
| 4 | POST | `/api/conversations` | 250 | yes | `host.createChat` | no | no | account |
| 5 | GET | `/api/conversations/:id/timeline` | 263 | no | `host.conversation`, `host.timeline` | conversation id | no | account |
| 6 | POST | `/api/conversations/:id/fork` | 270 | yes | `host.conversation`, `host.forkChat` | conversation id | no | account |
| 7 | POST | `/api/conversations/:id/forge-skill` | 279 | yes | `host.conversation`, `host.forgeSkillFromChat` | conversation id | no | account |
| 8 | GET | `/api/conversations/:id/stream` | 289 | no | `host.conversation`, `conv.watch` | conversation id | yes | account |
| 9 | GET | `/api/conversations/:id/messages` | 337 | no | `host.conversation`, `host.messages` | conversation id | no | account |
| 10 | POST | `/api/conversations/:id/messages` | 346 | yes | `host.conversation`, `host.submit` | conversation id | no | account |
| 11 | POST | `/api/conversations/:id/ask` | 355 | yes | `host.conversation`, `host.ask` | conversation id | no | account |
| 12 | POST | `/api/conversations/:id/abort` | 364 | yes | `host.conversation`, `host.abort` | conversation id | no | account |
| 13 | POST | `/api/conversations/:id/compact` | 370 | yes | `host.conversation`, `host.compact` | conversation id | no | account |
| 14 | GET | `/api/conversations/:id` | 376 | no | `host.conversation`, `host.messages` | conversation id | no | account |
| 15 | PATCH | `/api/conversations/:id` | 381 | yes | `host.conversation`, `host.setChatTitle`, `host.setArchived`, `host.configure` | conversation id | no | account |
| 16 | GET | `/api/memory` | 398 | no | `host.memory` | no | no | account |
| 17 | POST | `/api/memory` | 415 | yes | `host.addMemory` | no | no | account |
| 18 | PATCH | `/api/memory/:id` | 431 | yes | `host.updateMemory` | memory id | no | account |
| 19 | DELETE | `/api/memory/:id` | 445 | yes | `host.deleteMemory` | memory id | no | account |
| 20 | GET | `/api/reminders` | 452 | no | `host.reminders` | no | no | account |
| 21 | POST | `/api/reminders` | 456 | yes | `host.addReminder` | no | no | account |
| 22 | POST | `/api/reminders/:id/cancel` | 468 | yes | `host.cancelReminder` | reminder id | no | account |
| 23 | GET | `/api/routines` | 475 | no | `host.routines` | no | no | account |
| 24 | POST | `/api/routines` | 479 | yes | `host.addRoutine` | no | no | account |
| 25 | POST | `/api/routines/:id/cancel` | 506 | yes | `host.cancelRoutine` | routine id | no | account |
| 26 | GET | `/api/approvals` | 513 | no | `host.approvals` | no | no | account |
| 27 | POST | `/api/approvals/:id/decision` | 518 | yes | `host.decideApproval` | approval id | no | account |
| 28 | GET | `/api/notifications` | 526 | no | `host.notifications` | no | no | account |
| 29 | POST | `/api/notifications/read` | 530 | yes | `host.markNotificationsRead` | no | no | account |
| 30 | GET | `/api/usage` | 536 | no | `host.usage` | no | no | account |
| 31 | GET | `/api/skills` | 541 | no | `host.skills.list`, `host.skills.listErrors` | no | no | account |
| 32 | POST | `/api/skills` | 545 | yes | `host.skills.create` | no | no | account |
| 33 | GET | `/api/skills/:id` | 567 | no | `host.skills.get`, `host.skills.read` | skill id | no | account |
| 34 | DELETE | `/api/skills/:id` | 574 | yes | `host.skills.remove` | skill id | no | account |
| 35 | GET | `/api/mcp` | 583 | no | `host.mcp.getStatuses` | no | no | account |
| 36 | POST | `/api/mcp/:name/connect` | 588 | yes | `host.mcp.connect` | mcp server name | no | account |
| 37 | GET | `/api/mcp/:name/tools` | 595 | no | `host.mcp.listTools` | mcp server name | no | account |
| 38 | GET | `/api/policy` | 601 | no | `host.policy.getConfig` | no | no | account |
| 39 | PUT | `/api/policy` | 544 | yes | `host.policy.save` | no | no | account |
| 40 | GET | `/api/persona` | 530 | no | `host.persona` | no | no | account |
| 41 | PUT | `/api/persona` | 538 | yes | `host.updatePersona` | no | no | account |
| 42 | GET | `/api/sandbox` | 620 | no | `host.sandbox.status` | no | no | account |
| 43 | POST | `/api/sandbox/probe` | 625 | yes | `host.sandbox.probe` | no | no | account |
| 44 | GET | `/api/goals` | 631 | no | `host.goals` | no | no | account |
| 45 | POST | `/api/goals` | 635 | yes | `host.createGoal` | no | no | account |
| 46 | DELETE | `/api/goals/:id` | 662 | yes | `host.deleteGoal` | goal id | no | account |
| 47 | POST | `/api/goals/:id/criterion` | 668 | yes | `host.toggleGoalCriterion` | goal id | no | account |
| 48 | POST | `/api/goals/:id/evidence` | 676 | yes | `host.addGoalEvidence` | goal id | no | account |
| 49 | POST | `/api/goals/:id/status` | 687 | yes | `host.setGoalStatus` | goal id | no | account |
| 50 | GET | `/api/skill-drafts` | 703 | no | `host.skillDrafts` | no | no | account |
| 51 | POST | `/api/skill-drafts/:id/approve` | 711 | yes | `host.approveSkillDraft` | draft id | no | account |
| 52 | POST | `/api/skill-drafts/:id/discard` | 715 | yes | `host.discardSkillDraft` | draft id | no | account |
| 53 | DELETE | `/api/skill-drafts/:id` | 719 | yes | `host.forge.remove` | draft id | no | account |
| 54 | GET | `/api/events/log` | 727 | no | `host.events.readRecent` | no | no | account |
| 55 | GET | `/api/channels` | 733 | no | `host.channels.getStatuses`, `host.channelLinks` | no | no | account |
| 56 | PUT | `/api/channels/:id` | 738 | yes | `host.channels.updateChannel` | channel id | no | account |
| 57 | POST | `/api/channels/:id/start` | 750 | yes | `host.channels.startChannel` | channel id | no | account |
| 58 | POST | `/api/channels/:id/stop` | 754 | yes | `host.channels.stopChannel` | channel id | no | account |
| 59 | GET | `/api/channels/:id/qr` | 758 | no | `host.channels.getQr` | channel id | no | account |
| 60 | POST | `/api/channels/:id/test` | 762 | yes | `host.channels.sendTest` | channel id | no | account |
| 61 | GET | `/api/events` | 773 | no | `host.harness.observeDoc` for `ChatsDoc`, `RemindersDoc`, `NotificationsDoc`, `RoutinesDoc`, `ApprovalsDoc`, `MemoryDoc`, `GoalsDoc` | no | yes | account |
| 62 | GET | `/api/search` | 394 | no | `host.searchTranscript` | no | no | account |
| 63 | GET | `/api/workspace` | 490 | no | `host.listWorkspace` | no | no | account |
| 64 | GET | `/api/workspace/search` | 495 | no | `host.searchWorkspaceFiles` | no | no | account |
| 65 | GET | `/api/workspace/file` | 504 | no | `host.readWorkspaceFile` | no | no | account |
| 66 | PUT | `/api/workspace/file` | 510 | yes | `host.writeWorkspaceFile` | no | no | account |
| 67 | POST | `/api/workspace/move` | 519 | yes | `host.renameWorkspaceEntry` | no | no | account |
| 68 | DELETE | `/api/workspace/file` | 527 | yes | `host.deleteWorkspaceEntry` | no | no | account |

Totals: 68 shard-scoped API routes, of which 38 are mutating and 2 are SSE
(`/api/conversations/:id/stream`, `/api/events`).

Notes on individual handlers:

- `/api/health` is the only route that reads no account-scoped state. The shared
- `/api/health` is served before the session gate, so it is genuinely public;
  it reports only `ok`, the account count and the number of open shards.
- The conversation block (lines 257-396) resolves `host.conversation(id)` once at
  line 261, before any action is dispatched. A bad id therefore fails with
  `NotFoundError` for every conversation sub-route, including unsupported
  actions.
- `/api/conversations/:id` with no action and `GET` returns the message page
  (`host.messages`), not a bare conversation record.
- `/api/sandbox/probe` is a `POST` because it actively executes a probe, and it
  answers `502` when the probe reports failure (line 627).
- `/api/events` attaches seven document observers and streams `doc` / `end`
  events until the client disconnects.
- The workspace block (lines 490-533) answers `400` for a traversal or an
  absolute path, `404` for a missing entry, and `413` for a write over 2 MB. A
  `DELETE` on a populated folder needs `recursive=true`; a `POST` to
  `/api/workspace/move` refuses to overwrite an existing destination.
- `/api/workspace/search` and the agent's `search_files` tool call the same
  walker in `src/workspace/search.ts`, so both apply the same skip list, file
  size cap and result limit.

## Static routes

Served by `serveStatic` (line 111) for `GET` only, before any auth check, and
outside `/api/`. They read files from `web/` and never touch host state.
Line numbers point at the entry inside the `files` map (lines 112-119) or at the
`/fonts/` prefix check (line 121).

| Method | Path pattern | Line | Mutating | Host method | URL id | SSE | Access |
| --- | --- | --- | --- | --- | --- | --- | --- |
| GET | `/` | 113 | no | none | no | no | public |
| GET | `/index.html` | 114 | no | none | no | no | public |
| GET | `/app.js` | 115 | no | none | no | no | public |
| GET | `/styles.css` | 116 | no | none | no | no | public |
| GET | `/favicon.svg` | 117 | no | none | no | no | public |
| GET | `/icon.png` | 118 | no | none | no | no | public |
| GET | `/manifest.webmanifest` | 119 | no | none | no | no | public |
| GET | `/sw.js` | 120 | no | none | no | no | public |
| GET | `/fonts/<name>.woff2` or `.txt` | 121 | no | none | no | no | public |

The service worker is served from the same origin with `no-cache`, so a new
build is picked up on the next load; it caches only the app shell and skips
every `/api/` request.

Including static assets the server exposes 74 route patterns in total.

## Auth and admin routes

These live in `src/auth/routes.ts` and run before the shard gate. `public` means
reachable without a session; `session` means a valid `nova_session` cookie;
`admin` additionally requires `role = admin`. Every mutating route still needs
the CSRF header.

| Method | Path pattern | Mutating | Access | Notes |
| --- | --- | --- | --- | --- |
| GET | `/api/auth/status` | no | public | Whether any account exists and whether registration is open. |
| POST | `/api/auth/register` | yes | public | First account becomes `admin`; refused when registration is closed. |
| POST | `/api/auth/login` | yes | public | Throttled per (IP, account) and per IP; sets session and CSRF cookies. |
| POST | `/api/auth/logout` | yes | public | Deletes the session row and clears both cookies. |
| GET | `/api/auth/me` | no | session | Current user; re-issues the CSRF cookie if it is missing. |
| POST | `/api/auth/password` | yes | session | Re-authenticates with the current password before changing it. |
| GET | `/api/admin/users` | no | admin | Members plus session counts and the registration flag. |
| PATCH | `/api/admin/users/:id` | yes | admin | Disable/enable or reset a password; disabling drops that account's sessions. |
| GET | `/api/admin/settings` | no | admin | Registration flag. |
| PATCH | `/api/admin/settings` | yes | admin | Open or close registration; audited. |
| GET | `/api/admin/audit` | no | admin | Recent audit rows, newest first. |
| GET | `/api/admin/hosts` | no | admin | Ids and count of currently open shards. |
| DELETE | `/api/admin/hosts/:id` | yes | admin | Force-close one shard so its directory is quiescent before a backup. |
| GET | `/api/admin/model` | no | admin | Provider, model, base URL and `hasApiKey`; the key itself is never returned. |
| PUT | `/api/admin/model` | yes | admin | Save the instance model settings; audited, then idle shards reopen with them. |
| DELETE | `/api/admin/model` | yes | admin | Clear the stored settings and fall back to environment or pi config. |
| POST | `/api/admin/model/test` | yes | admin | Send one minimal completion using the stored settings or the unsaved draft in the body; `200` when the provider answers, `502` with its message when it does not. |

`/api/admin/model` is instance-level, not per account: the model choice lives in
`auth.sqlite` and every shard uses it. Saving while a shard is mid-turn leaves
that shard on its old model and returns its id in `busy`; it switches the next
time it is opened. `/api/bootstrap` answers `503 model_not_configured` while no
model can be resolved, which is how the browser knows to show the setup card.

## Routes that need an ownership check

Each route below reads an identifier from the URL. In the sharded design every
account has its own `data/users/<userId>/nova.sqlite`, so the lookup runs
against the caller's shard only: an id belonging to another account simply is
not present, and the existing not-found path already produces `404`. No extra
`ownerId` column or join is required.

| Route | Why the shard makes the check automatic |
| --- | --- |
| `GET /api/conversations/:id/timeline` | `host.conversation(id)` (line 261) opens the shard's conversation table and throws `NotFoundError` for a foreign id. |
| `POST /api/conversations/:id/fork` | Same `host.conversation(id)` gate at line 261; a foreign id never reaches `forkChat`. |
| `POST /api/conversations/:id/forge-skill` | Same gate at line 261; the second resolve inside `host.ts:1159` reads entries from the caller's shard only. |
| `GET /api/conversations/:id/stream` | Same gate at line 261; the observer is attached to a conversation resolved inside the caller's shard. |
| `GET /api/conversations/:id/messages` | Same gate at line 261; `host.messages` then pages within that shard. |
| `POST /api/conversations/:id/messages` | Same gate at line 261; `host.submit` writes into the shard that owned the id. |
| `POST /api/conversations/:id/ask` | Same gate at line 261; the request is queued on a shard-local conversation. |
| `POST /api/conversations/:id/abort` | Same gate at line 261; there is no cross-shard handle to abort. |
| `POST /api/conversations/:id/compact` | Same gate at line 261; compaction tasks land in the caller's shard. |
| `GET /api/conversations/:id` | Same gate at line 261, but this handler ignores `conv` and calls `host.messages(id)` (line 377), which also resolves inside the shard. |
| `PATCH /api/conversations/:id` | Same gate at line 261; title, archive and model changes apply to a shard-local row. |
| `PATCH /api/memory/:id` | `host.updateMemory` (`host.ts:667`) scans `MemoryDoc` in the caller's shard, finds nothing and returns `undefined`, which the route maps to `404` (line 441). |
| `DELETE /api/memory/:id` | `host.deleteMemory` (`host.ts:700`) returns `false` for an absent id, mapped to `404` at line 447. |
| `POST /api/reminders/:id/cancel` | `host.cancelReminder` (`host.ts:751`) only matches ids in the shard's `RemindersDoc`, returns `false`, and the route answers `404` (line 470). |
| `POST /api/routines/:id/cancel` | `host.cancelRoutine` (`host.ts:827`) matches ids in the shard's `RoutinesDoc` only; a miss returns `false` and the route answers `404` (line 508). |
| `POST /api/approvals/:id/decision` | `host.decideApproval` (`host.ts:858`) throws `NotFoundError("Unknown approval")` when the id is not in the shard, which becomes `404`. |
| `GET /api/skills/:id` | `host.skills.get` reads the shard's skill directory; a miss yields `404` at line 570. |
| `DELETE /api/skills/:id` | `host.skills.remove` (`registry.ts:361`) returns `false` when the directory is absent in the shard, mapped to `404` at line 577. |
| `POST /api/mcp/:name/connect` | `host.mcp.connect` resolves the name against the shard's MCP manifest (`requireServer`), so a name from another account cannot resolve. |
| `GET /api/mcp/:name/tools` | Same shard-scoped `requireServer` lookup; only servers listed in this account's manifest can be enumerated. |
| `DELETE /api/goals/:id` | `host.deleteGoal` (`host.ts:1051`) removes from the shard's `GoalsDoc`; an absent id returns `false`, mapped to `404` at line 664. |
| `POST /api/goals/:id/criterion` | `host.toggleGoalCriterion` goes through `mutateGoal`, which throws `NotFoundError("Unknown goal")` (`host.ts:1026`) for a foreign id. |
| `POST /api/goals/:id/evidence` | Same `mutateGoal` path; evidence is appended only to a goal present in the caller's shard. |
| `POST /api/goals/:id/status` | Same `mutateGoal` path; the status transition applies to a shard-local goal. |
| `POST /api/skill-drafts/:id/approve` | `host.approveSkillDraft` reads the draft directory inside the shard; a foreign id is not on disk. |
| `POST /api/skill-drafts/:id/discard` | Same shard-local draft lookup; a foreign id cannot be marked discarded. |
| `DELETE /api/skill-drafts/:id` | `host.forge.remove` (`forge.ts:326`) returns `false` when the draft directory is absent, mapped to `404` at line 721. |
| `PUT /api/channels/:id` | The id is a fixed channel enum, not a per-account record, so it is not an ownership token; the shard only scopes which config file is written. |
| `POST /api/channels/:id/start` | Same fixed enum: the id names an adapter type, and the shard scopes the credentials it starts with. |
| `POST /api/channels/:id/stop` | Same fixed enum; stopping only affects the caller's shard-scoped adapter instance. |
| `GET /api/channels/:id/qr` | Same fixed enum; the QR payload is produced by the shard's own adapter session. |
| `POST /api/channels/:id/test` | Same fixed enum; the test message is sent through the shard's configured credentials. |

32 of the 59 API routes carry a URL identifier.

### Unknown ids now answer 404 everywhere

An earlier audit found that `requireServer` (MCP), `forge.approve` /
`forge.discard`, and `requireDefinition` (channels) threw a plain `Error`, which
the central error mapper turned into `500`. They now throw `NotFoundError`
(`src/errors.ts`), so every id-bearing route answers `404` for an id that is
absent from the caller's shard. `scripts/test-multiuser.mjs` asserts this for
skills drafts, MCP servers and channels.
