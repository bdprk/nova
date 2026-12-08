# aedot vs OpenDot

This document records the comparison that drove aedot 2.0. It is the answer to
"can I take OpenDot and change a few things", written down so the decision does
not have to be re-derived later.

Both projects are TypeScript, both build on `@earendil-works/pi-durable`, and
both speak to the same seven IM platforms. They are not the same product.

## Size and shape

| | OpenDot | aedot |
| --- | --- | --- |
| Backend source | 407 files, ~203,000 lines in `src/` | 58 files, ~11,800 lines in `src/` |
| Front end | React 19 + Vite + Radix, 339 files, ~80,500 lines | 3 files, ~4,400 lines, no build step |
| Data | `better-sqlite3`, multi-tenant schema | `node:sqlite` through pi-durable, one owner |
| Runtime | `pi-coding-agent` 0.84 inside a runner, host or Docker | `pi-durable` 1.8 as the only orchestrator |
| Execution | Host + Docker agent-runner container | `none` / `local` / `microsandbox` / `opensandbox` |
| Desktop | Electron shell over the web client | MyGo WebView2 shell over the same web client |
| Auth | Users, sessions, cookies, admin bootstrap | none; loopback plus optional bearer token |
| Deployment | Node + Docker daemon, K8s-capable | one Node process, one SQLite file |

OpenDot is a self-hosted platform for a person *and a team*: workspaces, ACLs,
agent profiles, group chat with handoffs, a plugin catalog, smart-home
providers, Langfuse/OTel tracing, and a container runner. That breadth is why it
is 200k lines. aedot is one person's agent on one machine, so it can afford to
be 6% of the size and still cover the parts a person actually touches daily.

## Where the two actually differ

**Runtime boundary.** OpenDot's backend owns auth, queue, scheduler, channel
binding and ACL, and delegates execution to a separate agent runner process
(`container/agent-runner`, ~185k lines in `index.ts` alone) that drives
`pi-coding-agent`. aedot has no runner: `AgentHost` holds one `Harness`, and
every tool, extension, channel and scheduler task runs in that process against
the same SQLite file. Fewer moving parts, one commit boundary, no IPC contract
to keep in sync.

**Isolation.** OpenDot's isolation story is Docker, and only Docker. aedot
models execution as a `SandboxProvider` interface with four implementations, so
the desktop path is a microVM (`microsandbox`, no Docker daemon required) and
the server path is a remote control plane (`opensandbox`). The tool surface and
the policy engine do not change when the provider does.

**Memory.** Both use structured items with revisions and provenance. OpenDot's
`memory-store.ts` is ~60 KB and binds to its workspace/ACL/owner schema; it also
ships a Mem0 adapter (`mem0-private-*.ts`) that is off by default. aedot's
memory is ~1,200 lines: seven kinds, two scopes, revision, `validUntil`,
`supersedes`, plus an optional vector layer in a separate SQLite file. Borrowing
OpenDot's data model was the right call; borrowing its code would have dragged
in the tenant model.

**Channels.** Both have adapters for Feishu, Telegram, Discord, DingTalk, QQ,
WeChat and WhatsApp. OpenDot's adapters are 10–25x larger because they carry
streaming cards, rich content, per-group policy, outbox reliability and
multi-account routing. aedot's adapters are text-only and single-owner, which is
the honest scope for one user.

**What aedot added that OpenDot does not have.** A Flight Recorder that is a
pure projection of committed entries (no second trace store), Skill Forge with
an approval gate so the model cannot write its own permissions, and a goal
contract where `done` is rejected unless every criterion is checked.

## Why not copy OpenDot's source

1. **Product assumptions leak into code.** Every store in OpenDot carries a
   `workspace_id` and an owner. Removing that is not a patch; it is a rewrite of
   the persistence layer and everything that queries it.
2. **Dependency weight.** React 19, Radix, xterm, mermaid, Electron 39,
   `better-sqlite3`, Docker, Langfuse, OTel. aedot's install is a `npm install`
   and a Node process.
3. **Two runtimes.** Keeping `pi-coding-agent` would mean aedot has both a
   durable harness and a session-based agent, and two answers to "where did this
   run come from".
4. **Licence and provenance.** OpenDot is a paid product the user obtained. Its
   code is a reference, not a base to fork and ship.

The rule that came out of this: **borrow the product definition, rewrite the
implementation.** Identity, chat-first layout, goals, approvals, memory shape
and the seven channels are product decisions worth keeping. The schema, the
runner split, Docker-only isolation and the React app are implementation
decisions worth discarding.

## Module upgrade shortlist

Verified on GitHub on 2026-12-08. Licences are the deciding factor for anything
that would ship.

| Module | Chosen approach | Considered | Why not |
| --- | --- | --- | --- |
| Memory store | own thin layer + vector index | Mem0 (Apache-2.0, Python), MemOS (Apache-2.0, TS), Graphiti (Apache-2.0, Python), Letta (Apache-2.0) | all need a second runtime or a graph DB; memory writes would leave the durable commit |
| Vector search | in-process cosine over a capped map | `sqlite-vec` (Apache-2.0, pre-1.0) | not installed, extension loading is a Windows risk, corpus is small |
| Sandbox | `microsandbox` + `opensandbox` | Docker (OpenDot), Firecracker directly | no Docker daemon on the target machine; Firecracker is Linux-only |
| Skills | `SKILL.md` files + Forge drafts | plugin catalog with version snapshots | a catalog is a team feature; one user needs a folder and a review gate |
| MCP | `@earendil-works/pi-mcp` | bespoke client | transport and schema behaviour would drift from the runtime |
| UI | vanilla web client | React + Radix, CopilotKit (MIT) | build step and dependency weight for a single-user chat UI |
| Observability | JSONL event log | Langfuse / OTel | exporters are optional; the log must work with a text editor |
| Reference product shape | OpenDot's product definition | ashhart/OpenBot (MIT, 41★), nightly-labs/openbot (PolyForm NC) | OpenBot is a CLI workbench, not a personal agent; nightly-labs is non-commercial |

## The honest value judgement

Rewriting is justified where it removes a whole class of failure: one process
instead of two, one commit instead of a dual write, a microVM instead of a
Docker requirement, 4k lines of UI instead of 80k. It is *not* justified to
re-implement a scheduler or an IM protocol from scratch "for originality" —
those are solved, and the value is in the combination and the invariants, not in
novel code.

The differentiators worth defending are the three that fall out of the durable
substrate and cannot be bolted onto a session-based agent: a Flight Recorder
with real forks, a goal that cannot be self-completed, and a skill that stays
inert until a person approves it.
