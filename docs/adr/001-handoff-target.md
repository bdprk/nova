# ADR 001 — Handoff target is a configured conversation, not a derived child

- Status: accepted
- Date: 2026-12-08
- Spike: `scripts/spike-subconversation.mjs` (9/9 assertions, runnable offline)
- Unblocks: P4 (delegation / handoff)

## Question

Can one bot hand a subtask to another bot, wait for the answer, and read it back —
using only `pi-durable` primitives, with no second executor?

## Options considered

| Option | What it means | Verdict |
| --- | --- | --- |
| A. Child conversation owned by a task | Tool creates `tx.createConversation({ ownership: { kind: "task" } })`, then `runtime.conversation(id)` | **Rejected.** The record is created but its `pi.agent` has no model, so the submission settles `unanswered` with reason `no_model`. |
| B. Throwaway child created inside the tool | Same as A, created in the tool's own commit | **Rejected.** Same `no_model`: creation does not imply configuration. |
| C. Submit into the receiver's own configured conversation | Each bot owns a long-lived conversation with an explicit `agent`; the handoff submits into it and awaits the answer | **Accepted.** |

## What the spike proved

With option C, all of the following hold:

1. A tool running in the parent conversation can take an invocation-bound handle
   to a *different* conversation (`api.conversation(id)`).
2. It can `submit()` an input there and `wait()` for the settled answer.
3. The answer entry, its text, and its `usage` are readable from the parent.
4. The receiver's own transcript contains the handoff input and its answer, so the
   exchange is auditable from the receiver's side too.
5. The parent's transcript is unchanged apart from its own turn.
6. Both transcripts survive a process restart: this is committed state, not an
   in-memory call.

## Consequences

**P4 is a feature, not a research risk.** Delegation is a durable submit into the
receiver's session. No second scheduler, no second session store, no child runtime.

**A receiver must be a bot.** The precondition is structural: a conversation with
no `pi.agent` model cannot answer. This matches the product — a bot *is* a named,
configured assistant with its own history — so the constraint is a feature
boundary rather than a workaround. Validation in P4 should reject a handoff whose
target has no resolvable model, with the same `no_model` reason the runtime gives.

**The receiver's session is the unit of continuity.** Two handoffs into the same
bot continue one session, so the bot remembers what it was asked before. A
per-task ephemeral child would lose that; this shape keeps it.

## What the spike does not decide

- **Authorization.** The spike has no policy check. P4 still owes: effective
  permission = caller's permission ∩ receiver's policy ∩ grant; default grant is
  read-only, 10 minutes, 20k tokens.
- **Fan-out and depth.** The spike is one hop. Limits (depth 2, fan-out 3) and the
  "a model's text never dispatches another bot" rule are P4 work.
- **Result projection.** The spike returns the whole answer text. P4 should return
  `result_summary + evidence` and keep the child transcript behind a read-only view.
- **Cancellation.** Aborting the parent while a handoff is in flight needs an
  explicit rule; the spike does not exercise it.

## Evidence trail

The spike was written three times because the first two shapes failed:

- `NOT NULL constraint failed: tasks.status` — a task's `runtime.commit()` callback
  must return a `NextTaskState` (`{ status: "running", checkpoint }`), not an
  arbitrary object such as a conversation record.
- `Unknown provider: undefined` — a pi model entry needs its own `provider`,
  `baseUrl` and `api` fields; a bare `{ id }` does not resolve.
- `no_model` — the finding that shaped this ADR.

`agent-failure-log/2026-12-08.md` records those, so the next person does not
re-derive them.