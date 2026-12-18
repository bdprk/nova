<p align="center">
  <img src="logo.svg" width="120" alt="nova">
</p>

# nova

A durable personal agent that gives every account its own isolated store on your
own machine or a small VPS. Chat through the web client or seven IM platforms,
with structured memory, skills, MCP tools, reminders, scheduled routines, a
private workspace, and a policy engine — all backed by SQLite through
[`@earendil-works/pi-durable`](https://www.npmjs.com/package/@earendil-works/pi-durable).

nova is multi-user by construction: each account gets its own directory, its own
SQLite file, its own workspace and its own channel bindings, so isolation comes
from the filesystem rather than from remembering to filter every query. The
account, session and isolation model is in
[`docs/MULTIUSER.md`](docs/MULTIUSER.md). The roadmap in
[`docs/ROADMAP.md`](docs/ROADMAP.md) defines scope and what is explicitly out of
scope. Channel setup, per-platform limits, and the real-world caveats of each
integration are documented in
[`docs/CHANNELS.md`](docs/CHANNELS.md). Design rationale — why memory is local,
why the sandbox is an interface, and why IM adapters sit outside the agent — is
in [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md).
Verification status and known gaps are in [`docs/DELIVERY.md`](docs/DELIVERY.md).
The architectural choices and the alternatives that were rejected are in
[`docs/DESIGN.md`](docs/DESIGN.md); the product patterns they come from are in
[`docs/PATTERNS.md`](docs/PATTERNS.md); what the UI borrows from open-source
projects, and what it deliberately does not, is in
[`docs/UX-NOTES.md`](docs/UX-NOTES.md). How nova differs from OpenDot, and what
it deliberately does not copy, is in
[`docs/POSITIONING.md`](docs/POSITIONING.md). The canvas (microapp) design and
its sandbox are in [`docs/CANVASES.md`](docs/CANVASES.md).

## Screenshots

![Desktop shell: one page-drawn title row, the rail, and the composer](docs/screenshots/desktop.png)

![Bots: the rail, the switcher, and a bot profile with identity and voice](docs/screenshots/bots.png)

![Bot creator: a live avatar preview, a glyph grid, and a colour strip](docs/screenshots/bot-create.png)

![Phone layout: the drawer shows bots, conversations, and a 3-column nav grid](docs/screenshots/mobile.png)

![Group chat: a group row, the member strip above the composer, and an @mention being drafted](docs/screenshots/group.png)

![Channels: seven collapsed rows, one open credential form, and a connect check](docs/screenshots/channels.png)

![Memory drawer: hybrid recall, revision badges, expired items](docs/screenshots/memory.png)

![Goal cards in the transcript: in progress and completed with evidence](docs/screenshots/goals.png)

![Workspace drawer: browse folders, open a Markdown preview, search file contents](docs/screenshots/workspace.png)

![Canvas: a release board the agent built, open in the sandboxed viewer](docs/screenshots/canvas.png)

![Admin settings: member list with presence and a readable audit trail](docs/screenshots/admin.png)

All eleven images are captured from a seeded local instance with a headless
browser, not mockups. Run `npm run screenshots` to regenerate them.

## What it does

- **Durable chats** — every message, model turn, tool call, and task checkpoint is committed to SQLite before it is shown. Restart the process mid-run and it resumes from the last checkpoint.
- **Named bots** — each account can keep several assistants with their own name,
  a designed face (28 built-in silhouettes, each with its own colour and eyes),
  description and a four-part profile (`identity`, `soul`, `agents`,
  `tools`). A conversation binds one bot, and switching applies on the next
  message without restarting the shard. A bot may pin its own model; the implicit
  default (`nova`) cannot be deleted and falls back to the account persona.
- **Bot groups** — collect 2–8 of your bots into a named group and bind a chat to
  it. A leading `@name` picks who answers next (longest name wins, case-insensitive,
  CJK names work); with no mention the group's default speaker (the host) answers. The mention
  is stripped before the model sees it, and the active speaker persists across
  reloads.
- **Delegation** — a bot with delegation enabled calls `ask_bot` to hand one
  self-contained task to another bot. The task runs in the receiver's own
  session and the caller gets back a summary plus evidence, not the child
  transcript. Read-only by default; depth 2, at most three tasks per turn,
  queued per receiver,
  audited in `nova.handoffs`, and visible as a handoff card in the caller's
  transcript. A delegated approval surfaces to the person instead of parking in
  a session nobody watches. A crash does not leave a row running: the next boot
  settles the orphaned attempt and stops the resumed chain, so a fresh task is
  never queued behind work nobody is waiting for.
- **Files by dropping them** — drag a file onto the composer and it is written
  under `uploads/<date>/` in the workspace; the message carries the path, so the
  assistant reads the real bytes with its normal file tools.
- **Long-term memory** — `remember`, `recall`, and `forget` tools backed by a session document shared across conversations.
- **Structured memory** — every memory has a kind (`fact`, `preference`, `person`,
  `project`, `decision`, `procedure`, `event`), confidence, revision, tags, and
  optional expiry. Ranking mixes keyword matching, kind weight, recency, and
  confidence. Legacy `facts` are migrated automatically on open.
- **Memory inbox** — a memory the assistant writes is a proposal, not knowledge:
  it lands pending, stays out of recall, and appears in the inbox for the owner
  to keep or reject. Anything the owner writes is accepted immediately. This is
  the same boundary Skill Forge uses: the model proposes, a person enables.
- **Activity inbox** — one list of what needs the owner: pending approvals,
  proposed memories, failed delegations, failed routines, stalled goals,
  unread reminders. Each row can be marked done or snoozed; a failed delegation
  opens back to the conversation that asked. The list is a projection over state
  that is already committed; the only stored decisions are the owner's own, so
  the inbox cannot drift from the store it summarizes.
- **Scoped memory** — a memory says who may recall it later: `account` (every
  assistant in this account), `group` (only inside the group that wrote it),
  `bot` (only that specialist), or `conversation` (only that thread). Recall is
  filtered by the identity of the turn, so one bot's private note is invisible to
  another bot and a group's shared facts stay in that group. The memory drawer
  is the owner's view of the whole store; a write that names a narrower scope the
  current chat cannot supply is widened to `account` and says so, rather than
  becoming an item nobody can see. The old `global` scope migrates to `account`.
- **Hybrid recall** — an optional local vector index (`data/memory-vectors.sqlite`)
  adds cosine similarity to the keyword score, so a typo or a paraphrase can
  still find the right memory. The default provider is offline and needs no key;
  an OpenAI-compatible embedding endpoint is available for better semantics.
  `NOVA_MEMORY_RANKING=rrf` switches the fusion to reciprocal-rank fusion, and
  an optional rerank endpoint can reorder the top candidates before the limit is
  applied. Admins can change the vector mode, fusion mode and rerank settings
  from the settings drawer; idle shards reopen with the new mode. Keyword hits
  keep their priority in the default `tiered` mode. New memories can
  `supersede` older ones: the old item is expired but kept for audit.
- **Portable memory** — the whole memory store exports as readable JSON from the
  memory drawer and imports back with text-level deduplication, so a user can
  back up, edit or move their memory without touching SQLite.
- **Transcript search** — `Ctrl+K` opens search; one query scans every
  conversation in the account (newest first) and returns the matching user and
  assistant messages with a highlighted excerpt. Space-separated words must all
  appear, and a quoted phrase must appear literally. Clicking a hit opens that
  conversation and flashes the message, loading older pages when needed. Tool
  output and system prompts are not searched.
- **Skills** — a `SKILL.md` registry under `data/skills`. The agent sees names and
  descriptions, then loads full instructions with `load_skill`. Create and delete
  skills from the web UI or the API.
- **Skill Forge** — turn a finished conversation into a draft `SKILL.md`. Drafts
  land in `data/skills-drafts` and stay inert until you review and enable them, so
  the agent never writes its own permissions.
- **Goals** — a durable multi-turn delegation: objective, completion criteria,
  optional turn/minute budget, and evidence. The agent reports progress with
  goal tools; the UI blocks "done" until every criterion is checked.
- **Flight Recorder** — the whole conversation as one timeline (user, assistant,
  tool, error, with counts and timings). Fork from any message to branch a new
  conversation, or distil the transcript into a skill draft. It reads the entries
  pi-durable already commits, so it adds no second write path.
- **MCP** — stdio and Streamable HTTP servers via
  [`@earendil-works/pi-mcp`](https://www.npmjs.com/package/@earendil-works/pi-mcp),
  configured in `data/mcp/servers.json`, with status and tool discovery. An
  HTTP server that answers `401` is marked **needs sign-in**: the settings drawer
  opens its authorization page and accepts the redirect URL back. Tokens live in
  the account's own shard, never in the shared config. The `codemode` tool runs
  model-written JavaScript in a QuickJS sandbox and exposes the conversation's
  tools, including `mcp_call`, as `tools.*`; scripts survive a restart through
  the durable replay journal.
- **Policy engine** — first-match rules in `data/policy.json` for allow / ask /
  deny decisions on tools, paths, URLs, and commands.
- **Command execution** — off by default. Four providers share one interface:
  `docker` runs each bot in a persistent container on the host Docker daemon
  (the recommended VPS path; build the rich tool image with
  `npm run docker:build`), `microsandbox` boots a hardware-isolated Linux
  microVM on Windows/macOS/Linux with only the workspace bind-mounted,
  `opensandbox` runs the command in a container on a remote control plane
  (deprecated; prefer `docker`), and `local` is a workspace-confined host
  runner that needs explicit `NOVA_ALLOW_LOCAL=1`. Only the first three are
  isolation.
- **Seven IM channels** — Feishu/Lark, Telegram, Discord, DingTalk, QQ, WeChat
  (Tencent iLink), and WhatsApp. One owner per channel, deduplication, reply
  chunking, config UI, test send, and QR onboarding for WeChat and WhatsApp.
  Each channel can be pointed at one bot or one group, so the same roster is
  reachable from phone chat without opening the web app.
- **Event log** — JSONL records under `data/logs` for host lifecycle, memory
  changes, channel updates, and policy changes.
- **Message feedback** — each assistant answer carries a helpful / not helpful
  vote with optimistic versioning and an idempotent request id. The vote binds
  to the committed generation task, gets a stable local trace id, and survives
  a restart as a session document. The record and export contract are in
  [`docs/FEEDBACK.md`](docs/FEEDBACK.md).
- **Feedback export** — an optional metadata-only sink receives the vote,
  trace id, generation task and score; prompts, answers and tool output never
  enter the payload. Failed deliveries stay visible with attempt and error,
  and `POST /api/feedback/retry` re-queues them.
- **Evaluation gate** — `npm run eval` runs the versioned acceptance manifest,
  requires every named critical assertion exactly once, and writes a JSON
  report. CI runs the same gate and uploads the report.
- **Reminders** — durable sleeping tasks. A reminder survives restarts and posts a passive entry plus a notification when it fires; it does not burn model tokens just to remind you.
- **Routines** — scheduled prompts ("every day at 08:00", "every 2 hours", "once at..."). Each run posts into its conversation, survives restarts, and adds a notification when it finishes.
- **Private workspace** — `list_files`, `read_file`, `write_file`, `edit_file`, and
  `search_files` confined to `data/workspace`, plus a workspace drawer that
  browses, previews (Markdown rendered), creates, edits, renames, deletes and
  searches the same files. One path-containment module guards both the tools and
  the HTTP API, and the content search uses one shared walker, so a traversal or
  a match the UI can reach is exactly what the agent can reach — and each account
  can only see its own shard.
- **Canvases** — `create_canvas` turns a dashboard, calculator, checklist, chart
  or tracker into a self-contained HTML page under `canvases/` in the workspace.
  The Canvas drawer lists them, the transcript gets a card, and each page opens
  in an opaque-origin iframe with a deny-all network policy. Creating never
  overwrites; editing an existing canvas goes through the normal approval gate.
  The file is the canvas, so deleting it in the workspace drawer removes it from
  the list and the backup already covers it.
- **Heartbeat** — a cheap check on its own cadence (30 min by default) that stays
  silent inside quiet hours, stops at a daily budget, and writes at most one
  notification when something actually needs you. It starts no model run.
- **Daily brief** — the inbox opens with one line of what today holds: reminders
  due, active goals, routines that ran, and how many decisions are waiting. It is
  composed from committed state with no model call, so it costs nothing to open.
- **Trust ladder** — an approval is answered at one of three depths: allow once,
  allow for this session, or always allow this tool. The permanent rung writes a
  visible, revocable rule into `policy.json` tagged with the approval that created
  it; it is withheld for delete, send and spend categories, where the middle rung
  is the point. Session grants are process state and do not survive a restart.
- **Approvals for file changes** — overwriting or editing an existing workspace file parks the tool on a durable approval signal. The web UI shows a pending bar; the run resumes only after Allow or Deny, even across a restart.
- **Approvals from a phone** — a channel message that is exactly `y` or `n`
  answers the oldest pending approval for that conversation, so a parked channel
  turn is not a dead end away from the browser.
- **Approvals for commands** — the default policy answers `ask` for `run_command`, so a command parks on the same durable signal before anything executes.
- **Web fetch** — `fetch_url` with private-network blocking; disabled networking simply returns a tool error.
- **Web UI + CLI** — a dependency-free browser client streamed over SSE, and a terminal client that talks to the same server.

## Web client

The browser client is plain HTML, CSS, and JavaScript with no build step. It uses a neutral light canvas, one functional accent, Geist (bundled under the SIL Open Font License), and secondary actions that stay hidden until hover or focus. Conversation switches and drawers use the View Transitions API when the tab is visible and slowly degrade to a CSS transition otherwise; `prefers-reduced-motion` removes movement.

The sidebar reads top-down as the product does: the bot rail, then the
conversation list, then a compact nine-cell nav grid. Each conversation row
carries the glyph and colour of the bot that will answer, or the member count of
its group, so "who am I talking to" is answered before the chat is opened.

It is installable as a PWA over HTTPS: `/manifest.webmanifest` and `/sw.js` cache only the app shell, never `/api/` responses or the SSE streams.

## Requirements

- Node.js 24 or newer (uses the built-in `node:sqlite`).
- A model provider. Configure it in the browser on first run, or reuse the local pi CLI configuration, or set a standard provider environment variable.

## Quick start

```bash
npm install
npm start
```

1. Open `http://127.0.0.1:4317`.
2. Register the first account. It becomes the admin and gets its own shard under
   `data/users/<id>/`.
3. Open Settings → Model, fill in provider, model and API key, then press
   **Test** before saving.
4. Send a message. The same account can open every drawer: memory, goals,
   routines, channels, skills, workspace and the flight recorder.
5. Add a second person by registering again; the admin can close registration
   from Settings → Members once every account exists.

Want to see the moving parts without a model key? `npm run demo` boots a
throwaway instance and prints seventeen steps: account, conversation, memory
write and recall, memory export and re-import, goal, skill, the workspace
browser, policy, the seven channel adapters, the event log, and transcript
search. It makes no model call and deletes its temporary data on exit.

The same panel is where you switch the model later. Use the header model picker
to change the model for one conversation only.

The **Test** button in that panel sends one minimal completion with whatever is
in the form, before you save it. A wrong key or a base URL that is not
OpenAI-compatible comes back with the provider's own message and the round-trip
time, so a bad setup is caught in the browser instead of on the first chat.

Settings → Policy decides which tools the agent may use. The default action
applies to every tool without a rule of its own; per-tool rules choose allow,
deny, or ask, optionally narrowed by path, URL host, command prefix, or channel.
The JSON editor under the rule list is the escape hatch for matches the form
does not cover. Denied calls never reach the tool, and a policy that fails to
evaluate blocks the call instead of allowing it.

### Model configuration

nova looks for a model in this order:

1. `nova.config.json` / environment (`NOVA_PROVIDER`, `NOVA_MODEL`).
2. Model settings saved by the admin in the browser (`auth.sqlite`).
3. The local pi config at `~/.pi/agent/models.json` (or `PI_AGENT_DIR`), using its default provider and model. Credentials stay in pi's config; nova only reads them at runtime.
4. Standard environment keys: `OPENROUTER_API_KEY`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `DEEPSEEK_API_KEY`, `GOOGLE_API_KEY` / `GEMINI_API_KEY`.

The server always boots. If no model resolves, account-scoped requests answer
`503 {"code":"model_not_configured"}` and the client shows the setup card, so a
fresh install never dead-ends on a raw environment-variable error.

The browser path covers OpenAI-compatible providers (OpenRouter, OpenAI,
DeepSeek, Groq, Together, Moonshot, Mistral, xAI, Z.AI, MiniMax). For a provider
that needs another wire protocol, configure it in pi and pick it there. Magpie is
not required: the model panel’s **OpenAI 兼容（自定义 URL）** preset takes any
base URL and key.

### CLI

```bash
npm run ask -- "帮我看看工作区里有哪些文件"
npm run ask -- --new "开始一个新对话"
```

The CLI signs in with `NOVA_USERNAME` / `NOVA_PASSWORD` when both are set, or
prompts for them once. It then reuses the same cookie session and CSRF header
the browser uses.

With no message, the CLI opens a small REPL (`/new`, `/stop`, `/compact`, `/status`, `/exit`). It talks to the running server, so only one process ever writes the database.

## Configuration

Copy `.env.example` to `.env` or create `nova.config.json`. Environment variables win.

| Variable | Default | Meaning |
| --- | --- | --- |
| `NOVA_HOST` | `127.0.0.1` | Bind address. Keep it loopback unless it sits behind a TLS proxy. |
| `NOVA_PORT` | `4317` | HTTP port. |
| `NOVA_DATA_DIR` | `./data` | `auth.sqlite`, account shards, runtime files. |
| `NOVA_WORKSPACE` | `<data>/workspace` | Base for the file tools; each shard gets its own. |
| `NOVA_PROVIDER` | pi default | Provider id to use. |
| `NOVA_MODEL` | pi default | Model id within that provider. Model ids may contain `/`. |
| `NOVA_MODEL_WIRE` | inferred | `openai`, `anthropic` or `google`: the wire dialect for a custom gateway whose name does not reveal it. |
| `NOVA_THINKING` | `medium` | `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`. |
| `NOVA_DISPLAY_NAME` | `there` | How the agent addresses you. |
| `NOVA_PERSONA` | unset | Extra standing instructions appended to the system prompt. |
| `NOVA_ALLOW_PRIVATE_FETCH` | `false` | Allow `fetch_url` to reach loopback/private addresses. |
| `NOVA_SANDBOX` | `none` | `none`, `docker`, `microsandbox`, `opensandbox`, or `local`. Only the first three isolate. |
| `NOVA_SANDBOX_IMAGE` | `nova-agent:latest` when `docker`, else `alpine:3.20` | OCI image for the container / microVM / remote container. |
| `NOVA_ALLOW_LOCAL` | unset | Required to start with `NOVA_SANDBOX=local`; local mode executes commands directly on the host. |
| `NOVA_SANDBOX_NETWORK` | `deny` | `deny` or `allow` egress from the VM/container. |
| `NOVA_SANDBOX_TIMEOUT_SECONDS` | `300` | Hard ceiling for one command (1–3600). |
| `NOVA_SANDBOX_SERVER` | unset | OpenSandbox control plane, e.g. `sandbox.example.com:8080`. |
| `NOVA_SANDBOX_API_KEY` | unset | OpenSandbox API key. |
| `NOVA_CHANNELS_AUTOSTART` | `true` | Start enabled IM channels at boot. |
| `NOVA_LOG_EVENTS` | `true` | Write JSONL event logs. |
| `NOVA_SERVER` | `http://<host>:<port>` | CLI only: where the server lives. |
| `NOVA_USERNAME` / `NOVA_PASSWORD` | unset | CLI only: sign in without the prompt. |
| `NOVA_TRUST_PROXY` | `false` | Trust `X-Forwarded-For` / `X-Forwarded-Proto`; only behind a known proxy. |
| `NOVA_SCHEDULER_INTERVAL_MS` | `30000` | How often closed shards are checked for due reminders and routines. |
| `NOVA_HEARTBEAT_ENABLED` | `true` | Run a cheap proactive check that writes at most one notification when something needs the owner. No model call. |
| `NOVA_HEARTBEAT_INTERVAL_MS` | `1800000` | Minimum gap between two heartbeat checks (30 min). |
| `NOVA_QUIET_HOURS_START` / `NOVA_QUIET_HOURS_END` | `23` / `8` | Local hours when the heartbeat stays silent; equal values disable quiet hours. |
| `NOVA_HEARTBEAT_BUDGET_USD` | `0.3` | Daily proactive spend cap; once today's ledger exceeds it the heartbeat stops firing. |
| `NOVA_HANDOFF_TIMEOUT_MS` | `600000` | Wall-clock budget for one delegated turn; a timeout settles the handoff as failed. |
| `NOVA_HANDOFF_MAX_TOKENS` | `24000` | Receiver spend above this is reported as a budget failure. |
| `NOVA_MEMORY_AUTO_ACCEPT` | `0` | Confidence (0–1) at or above which an agent memory proposal is accepted without inbox review. 0 disables. |
| `NOVA_FEEDBACK_EXPORT_URL` | unset | Optional metadata-only feedback sink. HTTPS outside loopback. Unset disables export. |
| `NOVA_FEEDBACK_EXPORT_TOKEN` | unset | Bearer token for the feedback sink. |
| `NOVA_FEEDBACK_EXPORT_TIMEOUT_MS` | `5000` | Timeout for one feedback delivery attempt. |
| `NOVA_MEMORY_VECTORS` | `lexical` | `off`, `lexical` (offline hashing), or `remote` (embedding API). The admin settings drawer can override this for idle shards. |
| `NOVA_EMBEDDING_BASE_URL` | unset | OpenAI-compatible base URL, e.g. `https://api.openai.com/v1`. Required for `remote`. |
| `NOVA_EMBEDDING_API_KEY` | unset | Key for the embedding endpoint. |
| `NOVA_EMBEDDING_MODEL` | unset | Embedding model id, e.g. `text-embedding-3-small`. |
| `NOVA_EMBEDDING_DIM` | `1536` | Vector dimensions; must match the model. |
| `NOVA_MEMORY_RANKING` | `tiered` | `tiered` keeps keyword hits above vector-only matches; `rrf` fuses keyword and vector ranks. |
| `NOVA_MEMORY_RERANK` | `off` | `off` or `remote`; remote reranks the top candidates before the result limit. |
| `NOVA_RERANK_BASE_URL` | unset | Base URL of an OpenAI-compatible `/rerank` endpoint. Required for `remote`. |
| `NOVA_RERANK_API_KEY` | unset | Bearer token for the rerank endpoint. |
| `NOVA_RERANK_MODEL` | unset | Rerank model id. |
| `NOVA_RERANK_TIMEOUT_MS` | `8000` | Timeout for one rerank request. |
| `NOVA_RERANK_CANDIDATES` | `30` | Candidates passed to the reranker, 10–50. |

## Architecture

```
src/
  server.ts            boot, auth gate, static files; delegates API routes
  routes/              one module per resource, in first-match dispatch order
    index.ts           the ordered module list and the dispatcher
    health.ts          /api/health, /api/bootstrap
    conversations.ts   conversations, transcript pages, the live view SSE
    memory.ts          memory CRUD, export/import, transcript search
    feedback.ts        message votes, feedback export and retry
    work.ts            reminders, routines, approvals, notifications, usage
    workspace.ts       private workspace browse/read/write/move/delete/search
    canvases.ts        canvas list and the sandboxed preview page
    skills.ts          SKILL.md registry and inert Skill Forge drafts
    mcp.ts             MCP status, tools, OAuth sign-in
    settings.ts        policy, persona, sandbox, goals
    bots.ts            named bots and groups
    events.ts          the session-document SSE stream and the event log
  host.ts              Harness lifecycle and the operation surface
  host/bots.ts         bots and groups (the multi-bot roadmap extends this)
  api/types.ts         wire contract shared by every client
  models.ts            pi-ai provider setup, reusing pi config or env keys
  config.ts            .env/config loading and paths
  docs.ts              typed durable documents and entries
  workspace/           path containment, directory listing, bounded search
  canvases/            canvas slug, policy-wrapped document, list and read
  memory/              memory types, ranking, embeddings, rerank, vector index, search
  skills/              SKILL.md registry
  mcp/                 MCP server manager
  policy/              allow/ask/deny rule engine
  sandbox/             SandboxProvider: none / docker / local / microsandbox / opensandbox
  usage/               per-run cost ledger and the hook that charges it
  feedback/            message votes, trace binding and the metadata export queue
  observability/       JSONL event log
  channels/            channel types, manager, and 7 adapters
  extensions/
    persona.ts         identity, local time, current_time
    memory.ts          remember / recall / update_memory / forget
    skills.ts          list_skills / load_skill / create_skill / delete_skill
    mcp.ts             mcp_servers / mcp_tools / mcp_call
    sandbox.ts         sandbox_status / run_command
    reminders.ts       durable reminder task + tools
    routines.ts        durable scheduled routines + tools
    files.ts           sandboxed workspace tools
    canvases.ts        create_canvas / list_canvases
    web.ts             ssrf-guarded fetch_url
  cli.ts               terminal client
web/                   vanilla HTML/CSS/JS client (no build step)
```

### Costs are recorded per run

`GET /api/usage` returns two views. `session` is pi-durable's own `pi.usage`
totals; `ledger` is nova's per-run record, which carries what those counters
cannot: which conversation, which bot, which source (`chat`, `channel`,
`routine`, `handoff`, `brief`) and which model produced the spend.

The ledger is filled by an `afterRun` hook, not by each caller, so a new way to
start a run is charged without touching the submit path. A non-chat caller tags
its submission with an `app.source` entry; a typed message needs no tag and is
charged to `chat`.

- One `Harness` owns one SQLite file. The HTTP server is the only writer.
- Conversations are pi-durable conversations. The UI streams a conversation's structural view over SSE.
- Memory, chat metadata, reminders, routines, notifications, approvals, and
  channel links are session-scoped pi-durable documents. Memory entries are
  structured (`kind`, `scope`, `confidence`, `revision`, tags, expiry) rather
  than a flat fact list.
- Skills, MCP definitions, policy, channel configuration, and event logs live in
  files under `data/` and are owned by their corresponding managers.
- Reminders and routines are durable pi-durable tasks. They sleep without holding a process and are resumed by `harness.resume()` after a restart.
- The model is accessed through `@earendil-works/pi-ai`; the browser never sees provider credentials.

### HTTP API

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/health` | Process, model, storage, workspace info. |
| `GET` | `/api/bootstrap` | UI snapshot: conversations, models, memory, reminders, routines, notifications, usage. |
| `GET/POST` | `/api/conversations` | List or create conversations. |
| `GET` | `/api/conversations/:id/messages` | Transcript page (`before`, `limit`). |
| `GET` | `/api/conversations/:id/stream` | SSE view stream. |
| `POST` | `/api/conversations/:id/messages` | Submit input (`text`, optional `requestId`). |
| `POST` | `/api/conversations/:id/ask` | Submit and wait for the final answer. |
| `POST` | `/api/conversations/:id/abort` | Stop the current run. |
| `POST` | `/api/conversations/:id/compact` | Compact older context. |
| `PATCH` | `/api/conversations/:id` | Title, archive flag, model, thinking level. |
| `GET/POST/DELETE` | `/api/memory` | List, add, delete long-term facts. |
| `GET` | `/api/memory/about` | Account memory grouped for the "about me" view. |
| `POST` | `/api/memory/:id/accept\|reject` | Confirm or discard a proposed memory. |
| `GET` | `/api/inbox` | The activity inbox: what needs the owner, plus the brief. |
| `POST` | `/api/inbox/:id/done\|snooze` | Dismiss or snooze one inbox item. |
| `PATCH` | `/api/memory/:id` | Update a memory item. |
| `GET` | `/api/memory/export` | Download every memory as versioned JSON. |
| `POST` | `/api/memory/import` | Import an export; duplicate text is skipped. |
| `GET` | `/api/search?q=` | Search every conversation for a phrase; `limit` caps hits. |
| `GET/POST` | `/api/skills` | List or create skills. |
| `GET/DELETE` | `/api/skills/:id` | Read or delete a skill. |
| `GET` | `/api/mcp` | MCP server status. |
| `POST` | `/api/mcp/:name/connect` | Connect one MCP server. |
| `GET` | `/api/mcp/:name/tools` | List tools for one server. |
| `POST` | `/api/mcp/:name/sign-in` | Start (or resume) OAuth sign-in; returns the authorization URL. |
| `POST` | `/api/mcp/:name/sign-in/complete` | Exchange the pasted redirect URL for tokens. |
| `POST` | `/api/mcp/:name/sign-out` | Forget the stored OAuth credentials. |
| `GET/PUT` | `/api/policy` | Read or replace the policy file. |
| `GET` | `/api/sandbox` | Sandbox mode, availability, isolation flag, image, network. |
| `POST` | `/api/sandbox/probe` | Reachability check; creates a throwaway remote sandbox for `opensandbox`. |
| `GET` | `/api/events/log` | Recent JSONL events. |
| `GET/POST` | `/api/bots` | List or create named bots. |
| `PUT/DELETE` | `/api/bots/:id` | Edit or delete a bot; the default bot is not stored and cannot be deleted. |
| `PUT` | `/api/conversations/:id/bot` | Bind a chat to a bot (`botId`); an empty value clears the binding. |
| `GET/POST` | `/api/groups` | List or create bot groups (2–8 members). |
| `PUT/DELETE` | `/api/groups/:id` | Edit or delete a group; deleting clears the group binding on its chats. |
| `PUT` | `/api/conversations/:id/group` | Bind a chat to a group (`groupId`); also sets the active speaker. |
| `GET` | `/api/channels` | Channel status and conversation links. |
| `PUT` | `/api/channels/:id` | Update channel config. |
| `POST` | `/api/channels/:id/probe` | Validate the posted credentials without starting the channel. |
| `POST` | `/api/channels/:id/start\|stop` | Start or stop one channel. |
| `GET` | `/api/channels/:id/qr` | QR onboarding data for WeChat or WhatsApp. |
| `POST` | `/api/channels/:id/test` | Send a test message. |
| `GET/POST` | `/api/reminders` | List or create reminders. |
| `POST` | `/api/reminders/:id/cancel` | Cancel a reminder. |
| `GET/POST` | `/api/routines` | List or create routines. |
| `POST` | `/api/routines/:id/cancel` | Cancel a routine. |
| `GET` | `/api/handoffs` | Delegation audit rows: from/to bot, grant, depth, caller run and result. |
| `GET` | `/api/approvals` | List pending and decided file approvals; a delegated approval carries `viaBotId`. |
| `POST` | `/api/approvals/:id/decision` | Allow or deny a parked file change. |
| `POST` | `/api/workspace/upload` | Drop one file into the workspace; `path` and `file` are multipart fields. |
| `GET` | `/api/workspace/download?path=` | Save a workspace file, binary files included, as an attachment. |
| `GET` | `/api/canvases` | List canvases under `canvases/`, newest first, with title, path, size and update time. |
| `GET` | `/api/canvases/preview?id=` | The canvas HTML, served with a sandboxed no-network CSP; also opens in a tab. |
| `GET/POST` | `/api/notifications` | List notifications and mark them read. |
| `GET` | `/api/heartbeat` | What the heartbeat would decide now: config, today's spend, last check. |
| `POST` | `/api/heartbeat` | Run one heartbeat manually; returns `{fired, reason}`. |
| `GET` | `/api/events` | SSE stream of session documents. |
| `GET` | `/api/usage` | Session totals plus the per-run ledger (source, bot, model, cost); delegated spend is `handoff`. |
| `GET/PUT` | `/api/admin/memory` | Read or save memory vector mode, fusion mode, rerank mode and provider settings; idle shards reopen with them. |
| `GET/PUT` | `/api/admin/runtime` | Read or save the data directory and workspace to the external runtime file. |
| `POST` | `/api/admin/restart` | Ask the backend to exit so the desktop supervisor restarts it. |
| `GET` | `/api/conversations/:id/timeline` | Flight Recorder timeline (`limit`). |
| `POST` | `/api/conversations/:id/fork` | Fork a conversation at an entry (`at`, `title`). |
| `POST` | `/api/conversations/:id/forge-skill` | Draft a `SKILL.md` from the conversation. |
| `GET` | `/api/conversations/:id/feedback` | Feedback rows for one conversation. |
| `PUT` | `/api/conversations/:id/messages/:entryId/feedback` | Vote on one assistant entry (`value`, `requestId`, `expectedVersion`). |
| `GET` | `/api/feedback` | Every feedback row plus export counts. |
| `GET` | `/api/feedback/export` | Download the account's feedback as JSON. |
| `POST` | `/api/feedback/retry` | Re-queue pending or failed exports. |
| `GET/POST` | `/api/goals` | List or create goals. |
| `POST` | `/api/goals/:id/criterion` | Check or uncheck a completion criterion. |
| `POST` | `/api/goals/:id/evidence` | Attach evidence to a goal. |
| `POST` | `/api/goals/:id/status` | Pause, resume, finish, fail, or reopen. |
| `DELETE` | `/api/goals/:id` | Delete a goal. |
| `GET` | `/api/skill-drafts` | List forged skill drafts. |
| `POST` | `/api/skill-drafts/:id/approve\|discard` | Review a draft. |
| `DELETE` | `/api/skill-drafts/:id` | Delete a draft. |

Request and response bodies are JSON. `/stream` and `/events` are `text/event-stream`.

## Safety

- The server binds to `127.0.0.1` by default and requires an account login. Put it behind a TLS proxy before exposing it; set `NOVA_TRUST_PROXY=true` only when that proxy overwrites the forwarding headers.
- File tools reject absolute paths, `..`, and symlink escapes; they only operate under the workspace directory.
- `fetch_url` blocks loopback, link-local, private, and multicast addresses unless `NOVA_ALLOW_PRIVATE_FETCH=true`.
- Overwriting or editing an existing workspace file requires an explicit Allow from the UI. Creating a new file does not. The approval is a durable signal, so a restart does not lose the pending question.
- The workspace is a folder boundary, not a security boundary. Use
  `NOVA_SANDBOX=docker` (recommended on a VPS), `microsandbox`, or
  `opensandbox` when commands must be contained.
- Command execution is off by default. `NOVA_SANDBOX=local` runs commands on
  the host; it is not a container or VM. A configured but unavailable sandbox
  fails the tool call — it never falls back to host execution.
- Channel credentials are stored in `data/channels/channels.json`. Secret fields
  are masked in the API and never written to the event log.
- WhatsApp uses an unofficial Web client. Your number may be banned; use a
  dedicated number. WeChat uses Tencent iLink and may expire its session.

## Desktop app (MyGo)

A native Windows desktop app is available under [`desktop/`](desktop/README.md). It wraps the same web UI in a WebView2 window, starts the local Node backend automatically, adds a tray and login startup, and can optionally manage the Magpie reverse tunnel in Go. The packaged installer is `desktop/build/windows-amd64/nova-setup-0.1.0-amd64.exe`.

nova also ships a Magpie agent plugin under [`integrations/magpie-agent`](integrations/magpie-agent/README.md): an **nova** row appears on Magpie's Agents page, and the model picked there becomes nova's default model (`%USERPROFILE%\.nova\config.env`).

## Deployment

A Debian 12 VPS deployment (systemd + nginx + Let's Encrypt, with basic auth and
SSE-safe proxying) lives under `deploy/`: `install-server.sh` installs Node 24,
creates the service account, writes the unit, issues the certificate and
installs the reverse proxy. `backup.sh` snapshots `auth.sqlite` and then takes a
consistent `VACUUM INTO` copy of every account shard plus its workspace.
`restore.sh` puts an archive back into an empty data directory and checks every
database before it reports success. On the shared-box layout the uploader keeps
the running release at `~/nova.prev`, and `rollback-instabox.sh` swaps it back.
Set `DOMAIN` and `EMAIL` when running the installer; nothing in the repository
hard-codes a hostname.

The model path used during development is a reverse SSH tunnel from the Windows
host to the VPS loopback, so the PC's model catalog is used without exposing the
gateway publicly. `deploy/sync-magpie.sh` refreshes that catalog snapshot. This
is one option, not a requirement: a hosted provider key in
`/etc/nova/nova.env` works without any tunnel.

## Development

```bash
npm run typecheck
npm test           # unit tests for memory, policy, and channel ownership
npm run dev        # tsx watch
npm run smoke      # one model round-trip through the configured provider
npm run test:agent # a whole turn against a stub model, including a tool call
npm run eval       # versioned acceptance suites with a JSON gate
```

`test:agent` needs no provider key: it starts a local OpenAI-compatible stub in
this process, streams a `remember` tool call and an answer, and asserts that the
harness wrote the memory and recorded both turns. It is the check that covers
the tool-call path, which the durable-state tests never reach.

`npm run test:canvas` extends that same stub technique to the canvas path: the
model asks for `create_canvas`, the real tool writes the file and commits the
card, the list reads the title back, the preview carries the sandbox policy, and
a second account sees none of it.

`npm run eval` reads `scripts/eval/cases.mjs`, runs each suite against a
temporary shard, and writes `.nova-verify-evidence/eval.json`. A suite passes
only when its process exits zero and every named critical assertion appears
exactly once as a PASS line. The report records the manifest and suite hashes,
per-suite durations, parsed check counts and the failed assertion names; CI
uploads it as an artifact.

The live checks are opt-in because they need a provider that actually answers:

```bash
NOVA_LIVE_BASE_URL=... NOVA_LIVE_MODEL=... NOVA_LIVE_PROVIDER=... \
NOVA_LIVE_API_KEY=... npm run test:live        # two plain real turns
NOVA_LIVE_BASE_URL=... NOVA_LIVE_MODEL=... NOVA_LIVE_PROVIDER=... \
NOVA_LIVE_API_KEY=... npm run test:live:tools  # tool call + approval + restart
```

`test:live:tools` is the durable path with a real model: the model asks for
`edit_file`, the call parks on an approval, the backend is killed and restarted
on the same data directory, the approval is decided in the new process, and the
resumed run must write the file, record its memory and charge the ledger.
Without the `NOVA_LIVE_*` variables both scripts print `SKIP`.

`npm run test:generic` starts a loopback OpenAI-compatible stub and saves it
through the same admin API a self-hoster uses, proving that a non-Magpie
endpoint works end to end.

The HTTP and browser integration tests share `scripts/lib/nova-harness.mjs`:
it owns the disposable server, free port, cookie jar, JSON call helper, check
recorder and cleanup, so a test keeps only its scenario and assertions.

`npm run test:telegram` closes the loop that no other check touches: a local
Telegram Bot API stand-in long-polls, nova's real adapter receives the update,
claims the sender as the channel owner, runs an agent turn against a stub model,
and sends the answer back through the adapter's `sendMessage`. The Telegram
adapter takes an optional `apiRoot` for exactly this (and for a self-hosted Bot
API server).

Two checks only mean something on a real box:

- `npm run test:channels` builds every adapter with a deliberately invalid
  credential and requires the platform itself to reject it. A stubbed unit test
  cannot tell a correct adapter from one pointing at a dead host; this can.
- `npm run test:sandbox` runs a command through OpenSandbox and proves a file
  written inside the container appears in the host workspace. It skips unless
  `NOVA_SANDBOX_SERVER` is set, and needs `NOVA_SANDBOX_WORKSPACE` when the
  control plane only allows a specific host path.
- `npm run test:backup` builds a fixture shaped like one account shard, runs
  `deploy/backup.sh`, and checks the archive holds the database, workspace,
  skills, MCP servers, channel bindings and the root channel tokens. POSIX only;
  it skips on Windows.

`npm run dev` and `npm start` run TypeScript directly with `tsx`. There is no build output to manage.

## Design notes and references

This project was built by reading the pi-durable specification and examples,
then taking architecture ideas — not code — from several open-source personal
agents:

- [`earendil-works/pi`](https://github.com/earendil-works/pi) / `@earendil-works/pi-durable`: the durable harness, documents, tasks, sleeps, and view stream.
- [`disler/durable-pi`](https://github.com/disler/durable-pi): a small device-owned backend, SQLite per agent, clients that receive committed state.
- [`TannerMidd/pi-pocket`](https://github.com/TannerMidd/pi-pocket): mobile-first chat over durable pi.
- [`smixs/pi-durable-telegram`](https://github.com/smixs/pi-durable-telegram): an always-on gateway that keeps history in SQLite.
- [`meetopenbot/openbot`](https://github.com/meetopenbot/openbot): local-first
  event streaming, routines, approvals, and one server that owns agent state.
- [`najmuzzaman-mohammad/gawkbot`](https://github.com/najmuzzaman-mohammad/gawkbot)
  and [`hongfaqiu/rokbot`](https://github.com/hongfaqiu/rokbot): two open-source
  takes on Grok Bot. nova took the microapp/canvas product shape and the
  local-first hosting, not their bot desktops, voice or sharing model.
- [`block/goose`](https://github.com/block/goose): MCP and a local agent backend;
  it confirms MCP as the integration seam rather than a catalog of built-ins.

Longer notes on the product patterns behind Muse/nanoMuse and Grok Bot are in
[`docs/PATTERNS.md`](docs/PATTERNS.md). The decisions that follow from them are
in [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) and
[`docs/DESIGN.md`](docs/DESIGN.md). Decisions taken during the build, with the
alternatives that were rejected at the time, are in
[`docs/adr/`](docs/adr/001-handoff-target.md): handoff targets, the heartbeat rule,
the memory inbox, delegation approvals (`004-handoff-approval.md`), and the external runtime paths (`005-runtime-settings.md`).

nova's own contribution is the combination: a durable harness per account,
structured memory, skills, MCP, a policy engine, pluggable command sandboxes,
seven IM adapters, a dependency-free web client, and a CLI over the same API.

## Limitations

- Routines run while the server process runs. Sleeps are durable, so a missed run fires on the next start, but there is no wake-on-LAN or background service installer yet.
- Web search is not included; `fetch_url` only reads a URL you or the model already has.
- Canvases are offline by design: the preview blocks external scripts, styles,
  images and network calls, so a canvas that needs data must have that data
  written into the page. A public, revocable share link is not in this slice.
- Memory ranking is keyword-first with an optional vector layer. Vectors are
  brute-force cosine over a capped in-memory map, not `sqlite-vec`; the index is
  derived state and can be deleted at any time.
- `NOVA_SANDBOX=local` is not isolation. Use `docker` (needs a reachable Docker
  daemon, verified on Linux) or `microsandbox` (verified on Windows) for a real
  boundary.
- Channel adapters are implemented against the documented protocols but require
  real credentials and a live smoke test per platform before production use.
- `NOVA_SANDBOX=local` is a host runner, not isolation. With `docker`,
  `microsandbox`, or `opensandbox`, the guest only sees the bind-mounted
  workspace; the network is denied unless `NOVA_SANDBOX_NETWORK=allow`.
- Streamed assistant text is persisted through pi-durable's progress commits; a power loss can lose the last second of a stream, not the answer entry.
- Windows is the primary target. Paths and the CLI work on macOS/Linux, but the launcher is not packaged.

## License

MIT. See `LICENSE`.
