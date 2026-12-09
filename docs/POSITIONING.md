# nova vs. OpenDot

nova is not a fork of OpenDot and contains no OpenDot code. It is an
independent implementation on top of `pi-durable`, written to answer a narrower
question: what does a personal agent look like when the operator runs it on
their own machine or a small VPS, and several people share that one process
without sharing data?

This page records the differences so a reader can judge the work on its own
terms.

## The short version

| Dimension | OpenDot | nova |
| --- | --- | --- |
| Deployment | Server product with Docker-hosted execution | One Node process; no Docker required |
| Tenancy | Workspace membership and ACLs | Shard per account: separate directory, database, workspace, channels |
| Identity | One "Dot" persona with avatar and role | Several named bots per account, each with an avatar, a four-part profile and an optional model; one default per account |
| Groups | Multi-Dot group chat with explicit `@name` claims | Bot groups of 2–8 with leading `@name` routing, a persistent speaker, and the mention stripped before the prompt |
| Storage | Platform database plus external services | One SQLite file per account; memory vectors in a second local file |
| Runtime | Its own agent orchestration | `pi-durable` only: conversations, tasks, approvals, checkpoints |
| Execution | Host / Docker runner | `none`, `local`, `microsandbox` (microVM), `opensandbox` (remote) |
| Memory | Workspace memory documents | Structured items with kind, scope, confidence, revision, expiry, supersede, hybrid retrieval |
| Front end | React application | Build-free native JS PWA; a Go/MyGo desktop shell wraps the same UI |
| Licensing | Commercial distribution | This repository |

## What nova deliberately keeps

These are product patterns worth having, independent of who implemented them
first:

- A single agent with a name and standing instructions, not a chat toy.
- Several specialists under one account, each with a name, avatar, voice and
  optional model, instead of one global persona forced to be everything.
- A group of those specialists in one chat, where the person addresses the one
  they want and the transcript still reads as a normal conversation.
- A conversation-first layout, with the agent's state in side drawers rather
  than in a separate admin console.
- Long-running goals with explicit completion criteria, so the agent cannot
  declare success on its own.
- Human approval before an action that changes something the user already has.
- Skills as `SKILL.md` files, MCP for third-party tools, and a policy engine in
  front of both.
- Reachability from chat platforms, so the agent is usable away from the
  browser.

## What nova does differently

**Isolation is structural, not a filter.** Each account is a directory under
`data/users/<id>/` with its own `nova.sqlite`, workspace, skills, policy and
channel bindings. Cross-account access is a missing file, not a forgotten
`where user_id = ?`. The trade-off is that an operator cannot share a workspace
between accounts; that is out of scope on purpose.

**The durable substrate is the only orchestrator.** Conversations, model turns,
tool calls, approvals, reminders, routines and goals all commit through
`pi-durable`. There is no second queue and no second session store, so a crash
resumes from one checkpoint instead of reconciling two systems.

**Memory is explainable.** Every item has a kind, a scope, a source, a
confidence, a revision and an optional expiry. A replacement marks the old item
expired instead of deleting it, so a user can ask why the agent believes
something. Retrieval is keyword-first with an offline vector index that only
rescues misses; a fuzzy match can never outrank a literal one. The whole store
exports to readable JSON and imports back with deduplication.

**The sandbox is a seam, not a promise.** `local` is a host runner and is never
described as isolation. `microsandbox` gives a hardware-isolated microVM on
Windows; `opensandbox` runs the command in a remote container on a VPS. The
default is `none`, and an unavailable provider fails closed instead of silently
falling back to the host.

**The front end has no build step.** Three static files, one SSE stream, and
a small set of drawers. That keeps the deploy surface small and makes the PWA and the
desktop shell serve the same bytes.

## What nova does not claim

- A live inbound and outbound message has not been verified on every IM
  platform. The adapters implement the documented protocols and are covered by
  type checks and unit tests; each platform still needs one real credential
  test. `docs/DELIVERY.md` lists this as the largest open gap.
- `opensandbox` has not run against a real control plane in this environment.
- There is no billing, no smart-home integration, and no shared workspace.

## Why not reuse OpenDot's code

The memory store, the channel adapters and the UI are coupled to OpenDot's
workspace and ACL model. Copying a module would drag in that model, and nova's
whole point is a different one: a directory per account and one durable
harness. The product patterns are borrowed; the implementation is not.
