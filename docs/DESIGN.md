# Design decisions

This document records the choices that shaped nova and the alternatives that
were rejected. It is written so a later change can be judged against the
reasoning rather than against taste.

## Shape of the system

nova is one Node process, one durable harness, and one SQLite file per owner.
Everything that touches agent state goes through
`@earendil-works/pi-durable`:

- `Harness` runs the generation loop and owns conversation entries.
- Documents hold structured state (memory, chats, routines, approvals, goals).
- Tasks, sleeps and signals make long waits and parked tool calls survive a
  restart.
- The storage layer commits an entry, a document revision and a task
  transition in one transaction.

There is deliberately no second queue, no second session store, and no second
agent framework. A second store would create two answers to "what actually
happened in this run" and make recovery ambiguous.

```
browser / IM adapter / CLI
          │  HTTP + SSE
          ▼
       server.ts          routing, static files, event stream
          │
          ▼
       AgentHost          one Harness + extensions + policy + sandbox
          │
          ├── extensions   memory, skills, MCP, files, web, goals,
          │                reminders, routines, approvals, persona
          ├── services     SkillRegistry, SkillForge, McpManager,
          │                PolicyEngine, SandboxManager, EventLog
          └── channels     seven IM adapters, one binding per channel
          │
          ▼
   nova.sqlite (pi-durable)  +  memory-vectors.sqlite  +  workspace/
```

## Why the durable substrate is the differentiator

A session-based agent loses the run when the process dies. A durable one does
not: the last committed checkpoint is the truth, and the UI is a projection of
committed state. Three features fall out of that and cannot be bolted onto a
session-based design afterwards:

- **Flight Recorder** — the transcript, tool calls, errors and timings are a
  projection of entries that were already committed, so forking at any message
  produces a real branch instead of a copied chat log.
- **Goals that cannot self-complete** — a goal carries explicit criteria, and
  the status transition to `done` is rejected unless every criterion has
  evidence attached.
- **Skills that stay inert** — a generated skill lands as a draft on disk. It
  becomes loadable only after a person approves it, so the model cannot grant
  itself new permissions.

## Memory: own the model, rent the retrieval

Memory is a session document of structured items:

- `kind`: fact, preference, person, project, decision, procedure, event
- `scope`: account, group, bot, or conversation
- `confidence`, `revision`, `tags`, `validUntil`, `supersedes`
- ranking that blends keyword overlap, kind weight, recency and confidence

Retrieval has three modes. `off` is keyword-only. `lexical` (default) adds an
offline feature-hashing vector over word terms, ASCII trigrams and CJK
characters, so typos and word-form drift still match. `remote` calls an
OpenAI-compatible `/embeddings` endpoint and degrades to keyword ranking when
the provider fails. `NOVA_MEMORY_RANKING=rrf` fuses the keyword and vector arms
by reciprocal rank; an optional `NOVA_MEMORY_RERANK=remote` reorders the top
candidates through an OpenAI-compatible `/rerank` endpoint and falls back to the
fused order on failure.

Why not make an external memory service the core?

1. **Transaction boundary.** A memory write must commit with the conversation
   entry that produced it. A separate service forces a dual write, and a crash
   between the two leaves a fact that was said but not stored, or stored but
   not said.
2. **Operational weight.** The well-known memory services are Python processes,
   and some also need a graph database or a vector server. Requiring a second
   runtime contradicts "install and run".
3. **Explainability.** "Why do you remember this?" has to be answerable from
   stored fields. An opaque extraction pipeline cannot answer it.
4. **Data ownership.** Memory must be exportable as plain JSON without a vendor
   SDK.

The same reasoning applies to adopting a whole agent runtime: it would replace
the durable harness rather than extend it, which removes the property the
product is built on.

## Execution: a provider interface, never a silent fallback

Command execution is a `SandboxProvider` with four modes:

| Mode | Boundary | Use |
| --- | --- | --- |
| `none` | execution disabled | default |
| `local` | none; runs on the host | development only, never described as isolation |
| `microsandbox` | hardware-isolated Linux microVM | desktop, no Docker daemon needed |
| `opensandbox` | remote container on a control plane | VPS |

The invariant: if a sandbox is configured but unavailable, the tool returns an
error. It never quietly falls back to the host. The guest sees only the
bind-mounted workspace, and the network is denied unless explicitly opened.

## Channels: adapters outside the agent

Each IM platform is an adapter that turns a platform message into a harness
submission and turns the answer back into a platform message. The agent never
imports a platform SDK, so a broken credential degrades one channel and leaves
the rest running.

Channel bindings are persisted per channel, and a message whose owner does not
match the binding is rejected before any agent run is created. Platform quirks
that carry a time window (for example a passive reply window) are persisted with
their expiry rather than kept in process memory, because the window outlives a
restart.

## Client: thin, no build step

The web client is three files with no bundler. State arrives through one SSE
stream plus one bootstrap snapshot, and the window is a view over the server.
The desktop shell is a WebView2 window that starts the local backend; it owns no
credentials and no agent logic.

A component framework was rejected because the UI is a chat plus a set of drawers.
The cost of a build pipeline and a component tree is not repaid at this size,
and the same three files are served to the browser, the desktop shell and any
future mobile wrapper.

## Observability: a log a person can read

The default is append-only JSONL under `data/logs`, rotated and readable with a
text editor. Exporters (OpenTelemetry, a tracing backend) can be added, but the
core never requires one, and an absent exporter never drops an event silently.

Secrets never enter the event log; provider keys are masked at the API edge.

## What was rejected, and why

| Option | Verdict | Reason |
| --- | --- | --- |
| Fork a large multi-tenant agent platform | rejected | its workspace/ACL assumptions reach into every store; removing them is a rewrite, and the dependency weight (React app, container runner, tracing stack) contradicts a single install |
| External memory service as the core | rejected | dual write, second runtime, unexplainable recall |
| A second agent runtime alongside the durable harness | rejected | two sources of truth for a run |
| Docker as the only isolation story | rejected | no daemon on the target desktop; a microVM fits better |
| Graph database for memory | rejected | a few thousand items do not need one |
| Component framework and bundler for the UI | rejected | build cost exceeds the benefit at this size |
| Smart-home providers, billing, team groups | out of scope | not part of the product being built |

## The value judgement

Rewriting is justified where it removes a class of failure: one process instead
of two, one commit instead of a dual write, a microVM instead of a daemon
requirement, four thousand lines of UI instead of eighty thousand. It is not
justified to re-implement a scheduler or an IM protocol from scratch for
originality — those are solved problems, and the value is in the combination and
the invariants.
