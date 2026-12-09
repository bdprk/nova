# ADR 003 — A write is not a memory until the owner confirms it

- Status: accepted
- Date: 2026-12-09
- Spike: `src/memory/scope.test.ts`, `src/inbox/service.test.ts`,
  `scripts/test-memory-scope.mjs`, `scripts/test-inbox.mjs`

## Context

The memory system let the agent write long-term facts directly. Two problems
followed from that:

1. **No review boundary.** A hallucinated preference became indistinguishable
   from a fact the person stated. Once recalled, it steered every later turn.
2. **No visible queue.** When the agent wrote something, the person had no list
   of "what the assistant believes about me", except by opening the memory
   drawer and reading everything.

The Skill Forge already had the right split — the model drafts, the person
enables. Memory did not.

## Decision

1. **A memory the agent writes is a proposal.** It carries `pending: true`,
   is excluded from recall, and is surfaced in the activity inbox with keep /
   reject answers. The id is stable across the decision, so accepting clears the
   flag in place rather than rewriting the memory.
2. **A memory the owner writes is knowledge.** The drawer and the HTTP path
   write `pending: false`; the person is the source, so no second review.
3. **The inbox is a projection.** `nova.inbox` stores only the owner's decisions
   (`done`, `snoozed` maps); the rows themselves are derived from committed
   approvals, pending memories, unread notifications, failed routines and stalled
   goals. There is no inbox writer to keep in sync.
4. **The review is not a toll booth.** `NOVA_MEMORY_AUTO_ACCEPT` names a
   confidence at or above which a proposal is accepted in the same commit; 0
   (the default) keeps every proposal waiting.
5. **Scoped recall decides who sees the result.** Recall resolves the viewer from
   the conversation's bot and group bindings and filters by scope
   (`account` / `group` / `bot` / `conversation`), so accepting a memory does not
   automatically expose it to another bot or group.

## Alternatives rejected

| Option | Why not |
| --- | --- |
| Trust the model's write, review later | A wrong memory has already influenced turns before review. |
| A separate review database | Two sources of truth for the same item; acceptance would have to copy content. |
| Pending flag only, no inbox | The flag exists but nobody sees it; the person never learns a proposal waits. |
| Always require review | Thinking "do I want to remember this?" on every write makes the inbox noise and the assistant slow. |
| Auto-accept everything above 0.5 | Confidence is self-reported; the default must be conservative. |

## Consequences

- The agent's `remember` tool now returns "Waiting for confirmation" unless the
  owner set a threshold; that is a product statement, not a limitation.
- `GET /api/memory` returns pending proposals separately from knowledge, and the
  drawer's review block uses that list.
- Accepting or rejecting is the only way a proposal leaves `pending`; deleting
  the memory itself still works from the drawer.
- Migration: existing items have no `pending` field, which reads as `false`;
  every stored memory stays knowledge, as before.

## Evidence

- `src/memory/scope.test.ts` — 17 checks: visibility, scoping defaults, write
  narrowing, pending invisibility, accept-is-a-flag.
- `src/inbox/service.test.ts` — 8 checks: projection ordering, filtering, and
  heartbeat notifications not duplicated as work rows.
- `scripts/test-inbox.mjs` — 21 checks end to end: proposal, done, snooze,
  heartbeat, and done-marks-notification-read.
- `scripts/test-ui.mjs` — 55 checks including the inbox drawer and its buttons.