# HTTP Route Inventory

Complete inventory of the HTTP surface. The route patterns and the access
column are authoritative; the doc deliberately names the symbol that owns each
behaviour instead of a line number, so it does not go stale when the file is
edited. The routes live in `src/routes/`, one module per resource, and
`src/routes/index.ts` is the ordered dispatcher; `src/server.ts` only boots and
gates.

## How routing works

`startServer` creates a single `node:http` server. Each request is parsed into a
`URL` and then dispatched:

| Stage | Behaviour |
| --- | --- |
| Static files | `GET` requests outside `/api/` are offered to `serveStatic`. |
| CSRF gate | An authenticated mutating request (`POST`/`PUT`/`PATCH`/`DELETE`) must echo `nova_csrf` in `X-Nova-CSRF` and pass the HMAC check, else `403`. It runs before every handler, auth and admin included; `/api/auth/login` and `/api/auth/register` are exempt because no session exists yet to bind a token. |
| Auth routes | `/api/auth/*` and `/api/admin/*` go to `handleAuthRoutes`; login, register and `/api/health` are reachable without a session. |
| Session gate | Every other `/api/*` path needs a valid `nova_session` cookie, else `401`. |
| Shard dispatch | `registry.acquire(userId)` opens that account's `AgentHost`, then `handleApi` runs against it. |
| Fallback | Anything else returns `404 {"error":"Not found"}`. |

Inside `handleApiRoutes` a request runs the module list in `src/routes/index.ts`
in order, and the first module that claims it ends the response. Unmatched API
paths fall through every module and the dispatcher throws `HttpError(404,
"Unknown API route")`. Errors are translated centrally
in the `catch` block of the request handler in `startServer`: `NotFoundError`
becomes `404`, `HttpError` keeps its status, anything else becomes `500`.

Path patterns below are written in colon form. The exact expressions matched in
code are:

```
conversationMatch       /^\/api\/conversations\/([^/]+)(?:\/([^/]+))?$/
memoryMatch             /^\/api\/memory\/([^/]+)$/
reminderMatch           /^\/api\/reminders\/([^/]+)\/cancel$/
routineMatch            /^\/api\/routines\/([^/]+)\/cancel$/
approvalMatch           /^\/api\/approvals\/([^/]+)\/decision$/
skillMatch              /^\/api\/skills\/([^/]+)$/
mcpConnectMatch         /^\/api\/mcp\/([^/]+)\/connect$/
mcpToolsMatch           /^\/api\/mcp\/([^/]+)\/tools$/
mcpSignInMatch          /^\/api\/mcp\/([^/]+)\/sign-in$/
mcpSignInCompleteMatch  /^\/api\/mcp\/([^/]+)\/sign-in\/complete$/
mcpSignOutMatch         /^\/api\/mcp\/([^/]+)\/sign-out$/
goalMatch               /^\/api\/goals\/([^/]+)(?:\/([^/]+))?$/
draftMatch              /^\/api\/skill-drafts\/([^/]+)(?:\/(approve|discard))?$/
channelMatch            /^\/api\/channels\/([^/]+)$/
channelActionMatch      /^\/api\/channels\/([^/]+)\/(start|stop|qr|test|probe)$/
botMatch                /^\/api\/bots\/([^/]+)$/
botBindMatch            /^\/api\/conversations\/([^/]+)\/bot$/
groupMatch              /^\/api\/groups\/([^/]+)$/
groupBindMatch          /^\/api\/conversations\/([^/]+)\/group$/
feedbackListMatch       /^\/api\/conversations\/([^/]+)\/feedback$/
feedbackVoteMatch       /^\/api\/conversations\/([^/]+)\/messages\/(\d+)\/feedback$/
```

Every id segment is passed through `decodeURIComponent` before use.

## Column key

- **Mutating** — the request method is `POST`, `PUT`, `PATCH` or `DELETE`, per the
  usual HTTP convention. Most of these persist a change; a few (`POST
  /api/sandbox/probe`, `POST /api/mcp/:name/connect`) trigger an action instead.
- **URL id** — the route reads a resource identifier out of the path.
- **SSE** — the response is a `text/event-stream` opened by `sseStart`.
- **Access** — `public` means the handler touches no account-scoped data; `account` means it reads or writes data belonging to the authenticated account.

## API routes

| # | Method | Path pattern | Mutating | Host method(s) | URL id | SSE | Access |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | GET | `/api/health` | no | `host.sandbox.status()`, `host.setup` | no | no | public |
| 2 | GET | `/api/bootstrap` | no | `host.listChats`, `host.bots`, `host.memory`, `host.reminders`, `host.routines`, `host.approvals`, `host.notifications`, `host.usage`, `host.channelLinks`, `host.goals`, `host.skillDrafts`, `host.skills.list`, `host.channels.getStatuses`, `host.mcp.getStatuses`, `host.policy.getConfig`, `host.memorySearch.status` | no | no | account |
| 3 | GET | `/api/conversations` | no | `host.listChats` | no | no | account |
| 4 | POST | `/api/conversations` | yes | `host.createChat` | no | no | account |
| 5 | GET | `/api/conversations/:id/timeline` | no | `host.conversation`, `host.timeline` | conversation id | no | account |
| 6 | POST | `/api/conversations/:id/fork` | yes | `host.conversation`, `host.forkChat` | conversation id | no | account |
| 7 | POST | `/api/conversations/:id/forge-skill` | yes | `host.conversation`, `host.forgeSkillFromChat` | conversation id | no | account |
| 8 | GET | `/api/conversations/:id/stream` | no | `host.conversation`, `conv.watch` | conversation id | yes | account |
| 9 | GET | `/api/conversations/:id/messages` | no | `host.conversation`, `host.messages` | conversation id | no | account |
| 10 | POST | `/api/conversations/:id/messages` | yes | `host.conversation`, `host.submit` | conversation id | no | account |
| 11 | POST | `/api/conversations/:id/ask` | yes | `host.conversation`, `host.ask` | conversation id | no | account |
| 12 | POST | `/api/conversations/:id/abort` | yes | `host.conversation`, `host.abort` | conversation id | no | account |
| 13 | POST | `/api/conversations/:id/compact` | yes | `host.conversation`, `host.compact` | conversation id | no | account |
| 14 | GET | `/api/conversations/:id` | no | `host.conversation`, `host.messages` | conversation id | no | account |
| 15 | PATCH | `/api/conversations/:id` | yes | `host.conversation`, `host.setChatTitle`, `host.setArchived`, `host.configure` | conversation id | no | account |
| 16 | GET | `/api/memory` | no | `host.memory` | no | no | account |
| 17 | POST | `/api/memory` | yes | `host.addMemory` | no | no | account |
| 18 | PATCH | `/api/memory/:id` | yes | `host.updateMemory` | memory id | no | account |
| 19 | DELETE | `/api/memory/:id` | yes | `host.deleteMemory` | memory id | no | account |
| 20 | GET | `/api/reminders` | no | `host.reminders` | no | no | account |
| 21 | POST | `/api/reminders` | yes | `host.addReminder` | no | no | account |
| 22 | POST | `/api/reminders/:id/cancel` | yes | `host.cancelReminder` | reminder id | no | account |
| 23 | GET | `/api/routines` | no | `host.routines` | no | no | account |
| 24 | POST | `/api/routines` | yes | `host.addRoutine` | no | no | account |
| 25 | POST | `/api/routines/:id/cancel` | yes | `host.cancelRoutine` | routine id | no | account |
| 26 | GET | `/api/approvals` | no | `host.approvals` | no | no | account |
| 27 | POST | `/api/approvals/:id/decision` | yes | `host.decideApproval` | approval id | no | account |
| 28 | GET | `/api/notifications` | no | `host.notifications` | no | no | account |
| 29 | POST | `/api/notifications/read` | yes | `host.markNotificationsRead` | no | no | account |
| 30 | GET | `/api/usage` | no | `host.usage` | no | no | account |
| 30a | GET | `/api/feedback` | no | `host.feedbackItems`, `host.feedbackCounts` | no | no | account |
| 30b | GET | `/api/feedback/export` | no | `host.feedbackItems` | no | no | account |
| 30c | POST | `/api/feedback/retry` | yes | `host.retryFeedbackExport`, `host.feedbackCounts` | no | no | account |
| 30d | GET | `/api/conversations/:id/feedback` | no | `host.feedbackForChat` | conversation id | no | account |
| 30e | PUT | `/api/conversations/:id/messages/:entryId/feedback` | yes | `host.setMessageFeedback` | conversation id, entry id | no | account |
| 31 | GET | `/api/skills` | no | `host.skills.list`, `host.skills.listErrors` | no | no | account |
| 32 | POST | `/api/skills` | yes | `host.skills.create` | no | no | account |
| 33 | GET | `/api/skills/:id` | no | `host.skills.get`, `host.skills.read` | skill id | no | account |
| 34 | DELETE | `/api/skills/:id` | yes | `host.skills.remove` | skill id | no | account |
| 35 | GET | `/api/mcp` | no | `host.mcp.getStatuses` | no | no | account |
| 36 | POST | `/api/mcp/:name/connect` | yes | `host.mcp.connect` | mcp server name | no | account |
| 37 | GET | `/api/mcp/:name/tools` | no | `host.mcp.listTools` | mcp server name | no | account |
| 38 | GET | `/api/policy` | no | `host.policy.getConfig` | no | no | account |
| 39 | PUT | `/api/policy` | yes | `host.policy.save` | no | no | account |
| 40 | GET | `/api/persona` | no | `host.persona` | no | no | account |
| 41 | PUT | `/api/persona` | yes | `host.updatePersona` | no | no | account |
| 42 | GET | `/api/sandbox` | no | `host.sandbox.status` | no | no | account |
| 43 | POST | `/api/sandbox/probe` | yes | `host.sandbox.probe` | no | no | account |
| 44 | GET | `/api/goals` | no | `host.goals` | no | no | account |
| 45 | POST | `/api/goals` | yes | `host.createGoal` | no | no | account |
| 46 | DELETE | `/api/goals/:id` | yes | `host.deleteGoal` | goal id | no | account |
| 47 | POST | `/api/goals/:id/criterion` | yes | `host.toggleGoalCriterion` | goal id | no | account |
| 48 | POST | `/api/goals/:id/evidence` | yes | `host.addGoalEvidence` | goal id | no | account |
| 49 | POST | `/api/goals/:id/status` | yes | `host.setGoalStatus` | goal id | no | account |
| 50 | GET | `/api/skill-drafts` | no | `host.skillDrafts` | no | no | account |
| 51 | POST | `/api/skill-drafts/:id/approve` | yes | `host.approveSkillDraft` | draft id | no | account |
| 52 | POST | `/api/skill-drafts/:id/discard` | yes | `host.discardSkillDraft` | draft id | no | account |
| 53 | DELETE | `/api/skill-drafts/:id` | yes | `host.forge.remove` | draft id | no | account |
| 54 | GET | `/api/events/log` | no | `host.events.readRecent` | no | no | account |
| 55 | GET | `/api/channels` | no | `host.channels.getStatuses`, `host.channelLinks` | no | no | account |
| 56 | PUT | `/api/channels/:id` | yes | `host.channels.updateChannel` | channel id | no | account |
| 57 | POST | `/api/channels/:id/start` | yes | `host.channels.startChannel` | channel id | no | account |
| 58 | POST | `/api/channels/:id/stop` | yes | `host.channels.stopChannel` | channel id | no | account |
| 59 | GET | `/api/channels/:id/qr` | no | `host.channels.getQr` | channel id | no | account |
| 60 | POST | `/api/channels/:id/test` | yes | `host.channels.sendTest` | channel id | no | account |
| 60a | POST | `/api/channels/:id/probe` | yes | `host.channels.probeChannel` | channel id | no | account |
| 60b | GET | `/api/bots` | no | `host.bots` | no | no | account |
| 60c | POST | `/api/bots` | yes | `host.createBot` | no | no | account |
| 60d | PUT | `/api/bots/:id` | yes | `host.updateBot` | bot id | no | account |
| 60e | DELETE | `/api/bots/:id` | yes | `host.deleteBot` | bot id | no | account |
| 60f | PUT | `/api/conversations/:id/bot` | yes | `host.bindConversationBot`, `host.conversationBot` | conversation id | no | account |
| 60g | GET | `/api/groups` | no | `host.groups` | no | no | account |
| 60h | POST | `/api/groups` | yes | `host.createGroup` | no | no | account |
| 60i | PUT | `/api/groups/:id` | yes | `host.updateGroup` | group id | no | account |
| 60j | DELETE | `/api/groups/:id` | yes | `host.deleteGroup` | group id | no | account |
| 60k | PUT | `/api/conversations/:id/group` | yes | `host.bindConversationGroup`, `host.conversationGroup`, `host.conversationBot` | conversation id | no | account |
| 61 | GET | `/api/events` | no | `host.harness.observeDoc` for `ChatsDoc`, `RemindersDoc`, `NotificationsDoc`, `RoutinesDoc`, `ApprovalsDoc`, `MemoryDoc`, `GoalsDoc` | no | yes | account |
| 62 | GET | `/api/search` | no | `host.searchTranscript` | no | no | account |
| 63 | GET | `/api/workspace` | no | `host.listWorkspace` | no | no | account |
| 64 | GET | `/api/workspace/search` | no | `host.searchWorkspaceFiles` | no | no | account |
| 65 | GET | `/api/workspace/file` | no | `host.readWorkspaceFile` | no | no | account |
| 66 | PUT | `/api/workspace/file` | yes | `host.writeWorkspaceFile` | no | no | account |
| 67 | POST | `/api/workspace/move` | yes | `host.renameWorkspaceEntry` | no | no | account |
| 68 | DELETE | `/api/workspace/file` | yes | `host.deleteWorkspaceEntry` | no | no | account |
| 69 | POST | `/api/workspace/upload` | yes | `host.uploadWorkspaceFile` | no | no | account |
| 69a | GET | `/api/workspace/download` | no | `host.locateWorkspaceFile` | no | no | account |

## Routes added with P1

| # | Method | Path pattern | Mutating | Host method(s) | URL id | SSE | Access |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 69 | GET | `/api/memory/export` | no | `host.exportMemory` | no | no | account |
| 70 | POST | `/api/memory/import` | yes | `host.importMemory` | no | no | account |
| 71 | GET | `/api/memory/about` | no | `host.memoryAbout` | no | no | account |
| 72 | POST | `/api/memory/:id/accept` | yes | `host.decideMemoryProposal` | memory id | no | account |
| 73 | POST | `/api/memory/:id/reject` | yes | `host.decideMemoryProposal` | memory id | no | account |
| 74 | GET | `/api/inbox` | no | `host.inbox` | no | no | account |
| 75 | POST | `/api/inbox/:id/done` | yes | `host.decideInbox` | inbox item id | no | account |
| 76 | POST | `/api/inbox/:id/snooze` | yes | `host.decideInbox` | inbox item id | no | account |
| 77 | GET | `/api/heartbeat` | no | `host.heartbeatStatus` | no | no | account |
| 78 | POST | `/api/heartbeat` | yes | `host.heartbeat` | no | no | account |
| 79 | GET | `/api/canvases` | no | `listCanvases` over `host.config.workspaceDir` | no | no | account |
| 80 | GET | `/api/canvases/preview` | no | `readCanvas` over `host.config.workspaceDir` | canvas id (query) | no | account |

Totals: 92 shard-scoped API routes, of which 53 are mutating and 2 are SSE
(`/api/conversations/:id/stream`, `/api/events`).

Notes on individual handlers:

- `/api/health` is the only route that reads no account-scoped state. It is
  served before the session gate, so it is genuinely public; it reports only
  `ok`, the account count and the number of open shards.
- The conversation block resolves `host.conversation(id)` once, right after
  `conversationMatch`, before any action is dispatched. A bad id therefore fails
  with `NotFoundError` for every conversation sub-route, including unsupported
  actions.
- `/api/conversations/:id` with no action and `GET` returns the message page
  (`host.messages`), not a bare conversation record.
- `/api/sandbox/probe` is a `POST` because it actively executes a probe, and it
  answers `502` when the probe reports failure.
- `/api/events` attaches seven document observers and streams `doc` / `end`
  events until the client disconnects.
- The workspace block answers `400` for a traversal or an absolute path, `404`
  for a missing entry, and `413` for a write over 2 MB. A `DELETE` on a populated
  folder needs `recursive=true`; a `POST` to `/api/workspace/move` refuses to
  overwrite an existing destination.
- `/api/workspace/download` streams the file with its byte length and an
  attachment disposition; the 256 KB text-viewer limit does not apply, and a
  folder is `400`.
- `/api/workspace/search` and the agent's `search_files` tool call the same
  walker in `src/workspace/search.ts`, so both apply the same skip list, file
  size cap and result limit.
- `/api/canvases/preview` is the only route that answers `text/html`. It sends
  `Content-Security-Policy: sandbox allow-scripts; default-src 'none'; …`, so
  the page gets an opaque origin and no network access even when opened in its
  own tab. An invalid id is `400`; an unknown one is `404`; another account's id
  is also `404` because the workspace is a different shard.

## Static routes

Served by `serveStatic` for `GET` only, before any auth check, and outside
`/api/`. They read files from `web/` and never touch host state. The `files` map
in `serveStatic` is the source of truth for the fixed paths; anything under
`/fonts/` is additionally checked against `^[A-Za-z0-9._-]+\.(woff2|txt)$`.

| Method | Path pattern | Mutating | Host method | URL id | SSE | Access |
| --- | --- | --- | --- | --- | --- | --- |
| GET | `/` | no | none | no | no | public |
| GET | `/index.html` | no | none | no | no | public |
| GET | `/app.js` | no | none | no | no | public |
| GET | `/styles.css` | no | none | no | no | public |
| GET | `/favicon.svg` | no | none | no | no | public |
| GET | `/icon.png` | no | none | no | no | public |
| GET | `/manifest.webmanifest` | no | none | no | no | public |
| GET | `/sw.js` | no | none | no | no | public |
| GET | `/fonts/<name>.woff2` or `.txt` | no | none | no | no | public |

The service worker is served from the same origin with `no-cache`, so a new
build is picked up on the next load; it caches only the app shell and skips
every `/api/` request.

Including the nine static patterns the server exposes 77 route patterns in total.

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
| GET | `/api/admin/memory` | no | admin | Memory vector mode, fusion mode, rerank mode and provider fields; API keys are reduced to `has...ApiKey`. |
| PUT | `/api/admin/memory` | yes | admin | Save memory settings; audited, then idle shards reopen with the new mode. |
| GET | `/api/admin/runtime` | no | admin | The live data directory and workspace, the external settings file, and the saved draft. |
| PUT | `/api/admin/runtime` | yes | admin | Save absolute data-directory and workspace paths to the external runtime file; takes effect on restart. |
| POST | `/api/admin/restart` | yes | admin | Ask the process to exit so the desktop supervisor or process manager starts it again. |
| GET | `/api/handoffs` | no | account | The delegation audit rows, newest first: from/to bot, grant, depth and result. |

`/api/admin/model` is instance-level, not per account: the model choice lives in
`auth.sqlite` and every shard uses it. Saving while a shard is mid-turn leaves
that shard on its old model and returns its id in `busy`; it switches the next
time it is opened. `/api/bootstrap` answers `503 model_not_configured` while no
model can be resolved, which is how the browser knows to show the setup card.

`/api/admin/memory` follows the same rule: the vector mode, ranking mode and
rerank settings are instance-level, saved in `auth.sqlite`, and applied when an
idle shard reopens. The in-memory vector index is derived state, so switching
`off` / `lexical` / `remote` does not rewrite any memory item.

## Routes that need an ownership check

Each route below reads an identifier from the URL. In the sharded design every
account has its own `data/users/<userId>/nova.sqlite`, so the lookup runs
against the caller's shard only: an id belonging to another account simply is
not present, and the existing not-found path already produces `404`. No extra
`ownerId` column or join is required.

| Route | Why the shard makes the check automatic |
| --- | --- |
| `GET /api/conversations/:id/timeline` | The shared `host.conversation(id)` gate opens the shard's conversation table and throws `NotFoundError` for a foreign id. |
| `POST /api/conversations/:id/fork` | Same `host.conversation(id)` gate; a foreign id never reaches `forkChat`. |
| `POST /api/conversations/:id/forge-skill` | Same gate; the second resolve inside `forgeSkillFromChat` reads entries from the caller's shard only. |
| `GET /api/conversations/:id/stream` | Same gate; the observer is attached to a conversation resolved inside the caller's shard. |
| `GET /api/conversations/:id/messages` | Same gate; `host.messages` then pages within that shard. |
| `POST /api/conversations/:id/messages` | Same gate; `host.submit` writes into the shard that owned the id. |
| `POST /api/conversations/:id/ask` | Same gate; the request is queued on a shard-local conversation. |
| `POST /api/conversations/:id/abort` | Same gate; there is no cross-shard handle to abort. |
| `POST /api/conversations/:id/compact` | Same gate; compaction tasks land in the caller's shard. |
| `GET /api/conversations/:id` | Same gate, but this handler ignores `conv` and calls `host.messages(id)`, which also resolves inside the shard. |
| `PATCH /api/conversations/:id` | Same gate; title, archive and model changes apply to a shard-local row. |
| `PATCH /api/memory/:id` | `host.updateMemory` scans `MemoryDoc` in the caller's shard, finds nothing and returns `undefined`, which the route maps to `404`. |
| `DELETE /api/memory/:id` | `host.deleteMemory` returns `false` for an absent id, mapped to `404`. |
| `POST /api/reminders/:id/cancel` | `host.cancelReminder` only matches ids in the shard's `RemindersDoc`, returns `false`, and the route answers `404`. |
| `POST /api/routines/:id/cancel` | `host.cancelRoutine` matches ids in the shard's `RoutinesDoc` only; a miss returns `false` and the route answers `404`. |
| `POST /api/approvals/:id/decision` | `host.decideApproval` throws `NotFoundError("Unknown approval")` when the id is not in the shard, which becomes `404`. |
| `GET /api/skills/:id` | `host.skills.get` reads the shard's skill directory; a miss yields `404`. |
| `DELETE /api/skills/:id` | `host.skills.remove` returns `false` when the directory is absent in the shard, mapped to `404`. |
| `POST /api/mcp/:name/connect` | `host.mcp.connect` resolves the name against the shard's MCP manifest (`requireServer`), so a name from another account cannot resolve. |
| `GET /api/mcp/:name/tools` | Same shard-scoped `requireServer` lookup; only servers listed in this account's manifest can be enumerated. |
| `DELETE /api/goals/:id` | `host.deleteGoal` removes from the shard's `GoalsDoc`; an absent id returns `false`, mapped to `404`. |
| `POST /api/goals/:id/criterion` | `host.toggleGoalCriterion` goes through `mutateGoal`, which throws `NotFoundError("Unknown goal")` for a foreign id. |
| `POST /api/goals/:id/evidence` | Same `mutateGoal` path; evidence is appended only to a goal present in the caller's shard. |
| `POST /api/goals/:id/status` | Same `mutateGoal` path; the status transition applies to a shard-local goal. |
| `POST /api/skill-drafts/:id/approve` | `host.approveSkillDraft` reads the draft directory inside the shard; a foreign id is not on disk. |
| `POST /api/skill-drafts/:id/discard` | Same shard-local draft lookup; a foreign id cannot be marked discarded. |
| `DELETE /api/skill-drafts/:id` | `host.forge.remove` returns `false` when the draft directory is absent, mapped to `404`. |
| `PUT /api/channels/:id` | The id is a fixed channel enum, not a per-account record, so it is not an ownership token; the shard only scopes which config file is written. |
| `POST /api/channels/:id/start` | Same fixed enum: the id names an adapter type, and the shard scopes the credentials it starts with. |
| `POST /api/channels/:id/stop` | Same fixed enum; stopping only affects the caller's shard-scoped adapter instance. |
| `GET /api/channels/:id/qr` | Same fixed enum; the QR payload is produced by the shard's own adapter session. |
| `POST /api/channels/:id/test` | Same fixed enum; the test message is sent through the shard's configured credentials. |
| `POST /api/channels/:id/probe` | Same fixed enum; the override body is merged over the shard's stored config, a masked `***` keeps the stored secret, and no adapter is started. |
| `PUT /api/conversations/:id/bot` | The conversation id is ownership-checked by `host.conversation` before the binding document is written. |
| `PUT /api/bots/:id` | The bot id is a record inside the caller's shard; another account's id is a 404. |
| `PUT /api/conversations/:id/group` | Binds the chat to one of the caller's groups and switches the active speaker in the same transaction; a group from another account is a 404. |
| `PUT /api/groups/:id` | The group id is a record inside the caller's shard; every member must be one of the caller's own bots, and another account's id is a 404. |
| `DELETE /api/groups/:id` | Deleting a group also clears the group binding on any chat that pointed at it. |

39 of the 79 shard-scoped API routes carry a URL identifier; the rest are fixed
paths or fixed channel enums.

### Unknown ids now answer 404 everywhere

An earlier audit found that `requireServer` (MCP), `forge.approve` /
`forge.discard`, and `requireDefinition` (channels) threw a plain `Error`, which
the central error mapper turned into `500`. They now throw `NotFoundError`
(`src/errors.ts`), so every id-bearing route answers `404` for an id that is
absent from the caller's shard. `scripts/test-multiuser.mjs` asserts this for
skills drafts, MCP servers and channels.
