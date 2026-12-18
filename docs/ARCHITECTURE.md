# nova Architecture Decisions

This document explains why nova is built the way it is. It is the design
rationale behind the code, not an installation guide.

## Product boundary

nova is a local-first agent host that serves several accounts from one process.
Each account is a shard: its own directory, its own SQLite database, its own
workspace, its own skills, policy, MCP manifest and channel bindings. A
`HostRegistry` keeps at most a handful of shards open and closes idle ones, so
memory use stays flat as accounts accumulate.

This boundary is deliberate:

- The host can be restarted without losing a run, an approval, or a schedule.
- Isolation is structural. There is no shared table with a `user_id` column that
  a forgotten `where` clause could expose, because there is no shared table.
- A shard can be copied, backed up, moved or deleted on its own.
- IM channels stay simple: a channel belongs to exactly one account.

Identity lives in a separate `data/auth.sqlite` that holds only accounts,
sessions and an audit trail — never agent content. The full model, including the
threat table and the acceptance tests, is in [`MULTIUSER.md`](MULTIUSER.md).

Billing, shared workspaces between accounts, and smart-home control are out of
scope.

## Runtime: pi-durable is the only orchestrator

All agent execution goes through `@earendil-works/pi-durable`. It provides the
generation loop, conversation entries, durable tasks, sleeps, signals, tool
parking, compaction, subagents, and a task graph.

nova does not add a second queue, a second session store, or a second agent
framework. Adding one would create two sources of truth for a run and make
recovery ambiguous. nova stays close to the durable substrate because its
distinctive value is recoverability, not breadth.

## Memory: start with structured local memory, keep providers optional

nova's memory is a session-scoped `MemoryDoc` with structured items:

- `kind`: fact, preference, person, project, decision, procedure, event
- `scope`: account, group, bot, or conversation
- `confidence`, `revision`, `tags`, `validUntil`, `supersedes`
- ranking that blends keyword overlap, kind weight, recency, and confidence

Why not make Mem0, MemOS, Graphiti, or another memory project the core?

1. **Dependency and operations cost.** Mem0 and Graphiti are Python services;
   Graphiti also needs a graph database. nova is a Node process with one SQLite
   file. A default that requires a second runtime is not local-first.
2. **Privacy and ownership.** The canonical memory should be readable and
   exportable without a vendor SDK. A JSON document plus SQLite satisfies that;
   an opaque vector store does not.
3. **Failure semantics.** Memory writes should participate in the same durable
   commit as the conversation. A remote memory service introduces a partial
   failure between "the answer was produced" and "the fact was stored".
4. **Single user, small corpus.** For one person, a few thousand memories, and
   mostly explicit facts, careful keyword ranking is competitive with semantic
   search and far easier to debug.

The same logic applies to the retrieval layer: a vector index is useful, but it
is derived state. It can be deleted and rebuilt from the committed memory
document, so it never becomes a second source of truth.

The upgrade is additive, not a replacement. Memory ranking now has three modes:

- `off` — keyword ranking only, no vector index.
- `lexical` (default) — an offline feature-hashing provider turns each item into
  a 256-dimension unit vector over word terms, ASCII trigrams, and individual
  CJK characters. It needs no model, no network, and no key, and it survives
  typos and word-form drift that pure keyword matching misses.
- `remote` — an OpenAI-compatible `/embeddings` endpoint (1536 dimensions by
  default). A provider error degrades to keyword ranking for that query rather
  than failing recall.

Vectors live in `data/memory-vectors.sqlite`, a separate database from the
pi-durable conversation file. Keeping it separate matters: the conversation
database is the durable source of truth and is committed transactionally, while
the vector index is derived state that can be rebuilt, purged on a provider
change, or deleted without losing a memory. The index stores `id`, `provider`,
`hash`, `dim`, the vector blob, and `updatedAt`; deletions prune it, and a
provider or dimension mismatch purges and re-indexes.

Scoring stays keyword-first by default: the lexical score is authoritative, and
cosine similarity above 0.35 rescues items with no keyword hit. That ordering is
deliberate. For a personal corpus of a few thousand items, an exact term hit is
a stronger signal than a fuzzy neighbour, and the rule is easy to explain when a
user asks why a memory was recalled. `NOVA_MEMORY_RANKING=rrf` offers a second
fusion mode that combines the keyword and vector arms by reciprocal rank, which
avoids comparing the two incompatible score scales. An optional remote reranker
(`NOVA_MEMORY_RERANK=remote`) can reorder the top 10–50 candidates before the
result limit; a failed rerank request degrades to the fused order. These
settings are also exposed to admins in the settings drawer; idle shards reopen
with the saved mode, while a shard mid-turn keeps the mode it started with.

`sqlite-vec` was evaluated and rejected for now. It is pre-1.0 and not
installed; brute-force cosine over a capped 5,000-item in-memory map is a few
milliseconds and has no extension-loading risk on Windows. A `MemoryProvider`
adapter for Mem0, MemOS, or Graphiti remains possible behind the same interface,
but the built-in store stays the default.

## Sandbox: one interface, three tiers of trust

Command execution is a capability with a sharp trust boundary. nova models it
as a `SandboxProvider`:

- `none` (default): no command tool execution
- `local`: a host runner confined to the workspace, with secret stripping,
  output caps, timeout, and tree kill
- `microsandbox`: a hardware-isolated Linux microVM (libkrun-based) started from
  the Node process. The host workspace is bind-mounted at `/workspace`; nothing
  else on the host is visible. This is the desktop path and is verified on
  Windows.
- `opensandbox`: a container created on a remote OpenSandbox control plane. This
  is the VPS path: the nova process stays small and the untrusted command runs
  on a separate host.

The `local` provider is explicitly not a VM or a container. It reduces accidental
damage; it does not resist a malicious command. Keeping the interface stable
means adding real isolation does not change the tool surface or the policy
engine.

Two invariants hold across all four modes:

1. **No silent fallback.** If a provider is configured but unavailable (runtime
   missing, control plane unreachable, bad credentials), `run()` throws. The
   agent never degrades to host execution on its own.
2. **Deny by default.** The VM/container gets no network unless
   `NOVA_SANDBOX_NETWORK=allow`. Egress should be opened per task, not globally.

The provider is created once per host and reused: `microsandbox` keeps one VM
alive across commands (bounded by an idle timeout, not a wall-clock cap), and
`opensandbox` creates and tears down a sandbox per command. `POST
/api/sandbox/probe` reports reachability without running agent work.

## Skills and MCP: file-based, inspectable, revocable

Skills are directories with a `SKILL.md` manifest. The model sees names and
descriptions first, then loads a body on demand. This keeps the prompt small and
lets a person review exactly what instructions enter the context.

MCP servers are declared in `data/mcp/servers.json` and connected lazily. The
manager prefers `@earendil-works/pi-mcp` over a bespoke protocol client so that
transport behavior and schema validation stay aligned with the runtime. The
`codemode` extension from pi-durable adds a QuickJS sandbox whose scripts call
the conversation's tools, `mcp_call` included, as `tools.*`; pi-durable's
journal replays finished nested calls after a restart instead of running them
again.

content a person edits, diffs, and backs up. Durable documents are for runtime
state, not for authored assets.

## Bots: one identity per conversation, resolved inside the prompt

A bot is a named assistant inside an account: a display name, an avatar, an
optional model override, and a four-part profile (`identity`, `soul`, `agents`,
`tools`). The four names are the profile's contract, but the storage
is nova's own: two session documents (`nova.bots` and `nova.bot-bindings`) in the
account shard, not a second database.

The binding is read while the system prompt renders, not when the shard starts.
That is why switching a conversation's bot applies to the next message without a
restart, and why the conversation summary can carry just `bot {id, name, color,
avatarEmoji}` instead of duplicating the whole profile into every chat row.

The default assistant is synthesised, never stored: `id: "default"` is the
account persona under the product's name, so an install that never creates a bot
still has something to talk to, and "select the default" is simply "clear the
binding". A profile with `promptMode: "replace"` may replace nova's persona, but
not its safety invariants: honest failure reporting and asking before
destructive actions stay in every prompt.

### Groups: routing is a transcript fact, not a UI mode

A group is 2–8 of the account's own bots plus a default speaker, stored as
`nova.bot-groups` and bound to a chat through `nova.bot-group-bindings`. The
binding is the routing rule: an unmentioned message goes to the speaker the chat
last used, so a back-and-forth with one member does not need a mention on every
turn.

A leading `@name` in the submitted text retargets that chat's speaker before the
turn starts, and the prefix is removed from the text that is both prompted and
committed. That order matters: if the mention were only hidden in the client, the
model would see `@Atlas` and could echo it, and the transcript would disagree with
what the user meant. Because the speaker switch and the group binding are written
through the same document transaction, a crash cannot leave a chat bound to a
group that points at a deleted speaker.

Only a leading mention counts, matched longest-name-first and case-insensitively
so `@Sablex` never steals `@Sable`'s turn; a mid-sentence `@` is ordinary text.

### Channels reach the same roster

A channel owns one durable conversation, and that conversation can be bound to
a bot or a group like any other. The channel stores `agentId` as
`bot:<id>` or `group:<id>`; the manager resolves it on every inbound message
rather than caching, so deleting a member in the web UI degrades to the default
assistant on the next text instead of silently going quiet. This is the only
place where an outside surface selects an agent, and it goes through the same
binding documents as the web client, so there is no second routing path to keep
consistent.

### Skill Forge: the agent proposes, the person enables

A finished conversation often contains a procedure worth repeating. Skill Forge
turns that transcript into a draft `SKILL.md` and stops there. Drafts live in
`data/skills-drafts` with `status: pending` and are invisible to the agent until
someone approves them; approval copies the manifest into the real registry.

This split is the whole point. A system that lets the model write directly into
its own instruction set has handed the model a permission-escalation path: the
transcript it learns from may itself contain injected text. Forging a draft is
cheap and useful; enabling it is a deliberate human act.

## Goals: a contract the model cannot mark done by itself

A goal is a durable delegation that spans turns: an objective, a list of
completion criteria, an optional turn/minute budget, and an evidence log. The
model gets tools to report progress and attach evidence; it does not get a tool
that says "finished".

Two rules keep that honest:

- `done` requires every criterion to be checked. The UI disables the button
  until then, and the service rejects the transition.
- Terminal goals are immutable. Reopening is an explicit transition, not a
  silent edit, so the history of what was claimed stays readable.

Budgets are advisory in the sense that exceeding one marks the goal exhausted
rather than killing the process; the point is to make an overrunning delegation
visible, not to add a second scheduler.

Every goal write also appends an `app.goal` entry to the owning conversation in
the same commit as the goal document, so the chat transcript, the Flight
Recorder, and the goal list can never disagree about when a goal started or
changed status. The entry carries only a marker (`id`, `title`, `at`, and a
status when the state changed); the authoritative record stays in
`nova.goals`.

## Flight Recorder: free because the substrate already commits

Most agent products bolt on tracing as a second write path: the run happens,
then an exporter ships spans somewhere else, and the two views drift. nova does
not need that. pi-durable already commits every user message, assistant turn,
tool call, and checkpoint as an entry with a monotonic id.

`buildTimeline` is a pure function over those entries. It sorts, classifies,
counts, and extracts titles and tool names; it writes nothing. The drawer calls
`GET /api/conversations/:id/timeline`, and forking calls `conv.fork(at)`, which
is also a substrate primitive. There is no separate trace store to keep in sync,
and a fork is a real branch of the same durable history rather than a copy of a
log.

That is why the feature is cheap here and expensive elsewhere: it is a
projection of state nova already owns, not a new subsystem.

## Policy: decide before acting, log after

The policy engine is a first-match rule list. It answers one question for a tool
call: allow, ask, or deny. It is intentionally small:

- predictable ordering, so a rule change has an obvious effect
- no hidden model judgment in the security path
- `ask` returns a clear "approval is not available" error rather than silently
  executing

This is the seam where a future durable approval flow, per-task budgets, and
per-channel restrictions plug in without touching every tool.

The rules are enforced in one place: `nova-guard` registers a `beforeTool` hook
on the built-in tool task, so a `deny` reaches every tool, including MCP servers
and skills, without each extension re-implementing it. The hook maps a call to
the fields a rule can match (`tool`, `path`, `url`, `command`, `channel`) and
reads only documented argument names — a tool that carries its path under a
different key does not accidentally satisfy a path rule. A policy that throws
while being evaluated blocks the call rather than falling through to allow.

`ask` is honoured by the tools that own an interactive gate (`write_file`,
`edit_file`, `run_command`, `delete_skill`); for any other tool the guard blocks
with an explicit message instead of pretending an approval happened.

The same hook caps every tool result at 24,000 characters of text. Individual
tools already limit what they produce, but MCP servers are third-party code and
a single unbounded result can push the conversation it was answering out of the
context window.

## Channels: adapters, not a second agent

Each IM adapter translates platform events into an `InboundMessage` and platform
calls into text chunks. The manager owns deduplication, serialization per chat,
owner binding, and conversation mapping. The agent never knows which platform a
message came from.

Owner binding is per channel. Telegram and Feishu use unrelated sender ids, so a
single global owner would lock the second platform out. A configured `ownerId`
overrides automatic binding; clearing it rebinds on the next message.

Files follow the same split. An adapter downloads what the sender attached and
puts it on the `InboundMessage`; the manager writes it to
`workspace/inbox/<channel>/<message>/` with a sanitized name and appends the
relative paths to the prompt. The agent then reads them with its ordinary file
tools, so no channel-specific attachment code exists in the runtime. Outbound
files work in reverse: anything a turn writes to `workspace/outbox/` is sent by
adapters that implement `sendFiles`, then moved to `outbox/sent/` so it is not
delivered twice. Telegram and Discord implement both directions; the remaining
adapters keep text-only delivery until their media APIs are verified.

The cap is 20 MB per file and five files per message. A download that exceeds
it is dropped rather than truncated, because a half-file is worse than a clear
"could not attach this" turn.

WeChat and WhatsApp are the two integrations with real operational caveats:
WeChat iLink sessions expire, and WhatsApp uses an unofficial Web client that can
get a number banned. Both are disabled by default and carry that warning in the
UI.

## Observability: local first, export later

The default event log is JSONL under `data/logs`. It is append-only, rotated, and
readable without a service. This matches the product: a person should be able to
answer "what did my agent do?" with a text editor.

OpenTelemetry or Langfuse can be added as exporters. They are not required for
the core to work, and the absence of an exporter never drops an event silently.

## Scope: what nova is, and what it is not

nova covers:

- channels as first-class adapters with per-platform delivery rules
- structured memory with revisions, provenance, and forget semantics
- a capability manifest and a policy layer before tool execution
- host versus isolated execution as an explicit choice
- a desktop shell that is only a client of the server

nova leaves out, on purpose:

- team groups, ACL sharing, billing
- smart-home providers
- a second agent runtime alongside the durable harness
- a component framework and bundler for the UI
- Docker as the only isolation story

The full reasoning, including the alternatives that were rejected, is in
[`DESIGN.md`](DESIGN.md). The short version: every assumption nova carries is
visible in `src/` and reversible, and nothing is inherited from a larger
platform that would have to be removed first.

## Failure modes we design for

| Failure | Expected behaviour |
| --- | --- |
| Process crash during a run | Committed entries survive; the task resumes or is reported as interrupted |
| Model provider error | Retry policy runs; the conversation shows the failure without losing earlier entries |
| Channel credential expired | That channel reports `error`; other channels keep working |
| Channel owner mismatch | The message is rejected; no agent run is created |
| Policy denies a command | The tool returns a reason; nothing executes |
| Workspace path escape | The file tool rejects the path before touching disk |
| Memory document corrupted | The host reports the error; it does not silently truncate memory |
