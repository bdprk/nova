# ADR 004 — Delegation is a tool, not a conversation

- Status: accepted
- Date: 2026-12-09
- Spike: `scripts/test-handoff.mjs`, `scripts/test-handoff-approval.mjs`

## Context

Groups already route a turn to one member. That is useful, but it is not
collaboration: a host that answers "Atlas will handle the research" has not
actually asked Atlas, and a person has to copy the question to another chat.
Free-running bot-to-bot chat was rejected: two models that can address each
other can loop, spend without bound, and route around the owner's rules.

## Decision

1. **One tool delegates.** `ask_bot(bot, instruction, expected, depth)` submits
   the instruction into the receiver's own durable session, waits for its
   answer, and returns a summary plus evidence (the answer's opening lines and
   an entry id). The caller never receives the receiver's transcript.
2. **Only a bot with `delegate: true` may call it.** Plain text that names
   another member does nothing; there is no sentence-level routing between
   bots. This is the rule that prevents a model from starting a free-for-all.
3. **Default grant is read-only** (`read_file`, `list_files`, `search_files`,
   `fetch_url`, `recall`). A caller may request a wider grant, but policy still
   applies inside the receiver's turn.
4. **Sessions are per bot × group.** A bot's direct session and its session in
   each group are separate histories, so a task in one group cannot leak its
   context into another. Two callers asking the same bot are queued in order.
5. **Depth is 2 and both handoff budgets are 3, and depth is derived, not declared.** A run may hand off at most three tasks in total, not only three at once; a finished task counts against the turn's budget too, so a host cannot decompose without end. A
   conversation that is itself a running receiver session adds one hop; the
   model cannot pass a smaller number to recurse. A nested handoff is visible;
   a chain cannot quietly recurse. The caller's conversation gets an `app.handoff` card for
   running → done/failed/cancelled.
6. **The audit row is the truth.** `nova.handoffs` records from/to, instruction,
   grant, depth, caller run id, answer entry id and outcome; `GET /api/handoffs`
   exposes it.
7. **Approvals surface where the person is looking.** A receiver's approval is
   written in the receiver's session, but the account-wide approvals view tags
   it with `viaBotId`, and the inbox already projects every pending approval.
   Approving from the caller's side releases the parked receiver.
8. **Cancellation reaches the receiver, and its receivers.** Aborting the
   caller's conversation settles its running row as `cancelled`, aborts that
   receiver's session, and walks into any deeper handoff the receiver started.
   Each row is marked before its session is aborted, so a later failure cannot
   overwrite the owner's decision.
9. **Spend carries the asking run.** The receiver's input carries
   `app.source{source:"handoff", ref: handoffId}`, so the usage ledger reports
   the cost under `handoff`; the row's `callerRunId` joins it back to the turn.

10. **A crash does not leave delegation wedged.** When the process restarts, rows whose boot id is not the new one are settled as failed at first read, and both ends of their resumed chain are aborted. A fresh request then runs on the receiver session the bot already had, instead of queuing behind work nobody is waiting for.

## Alternatives rejected

| Option | Why not |
| --- | --- |
| Let bots mention each other in text | Unbounded loops, no grant, no audit; the model becomes the router. |
| Shared scratch conversation | Interleaved tasks and cross-talk; no single identity or approval owner. |
| Fire-and-forget submit | The caller cannot summarise what it never received; a failed task looks done. |
| Return the full child transcript | Doubles token cost and defeats the summary boundary. |
| Per-bot platform tokens | Platforms such as Telegram do not deliver one bot's messages to another; one token per platform, with the speaker in the reply prefix. |

## Consequences

- Only failed handoffs enter the activity inbox; a done one lives in the card and the audit list. A row for every success would turn the inbox from decisions into a log.


- A done card opens the receiver's session as a read-only evidence view: the composer is disabled, because that session is machinery, not another chat.


- `ask_bot` is synchronous by design; the wait has a ten-minute budget
  (`NOVA_HANDOFF_TIMEOUT_MS`) and the receiver's spend is checked against
  `NOVA_HANDOFF_MAX_TOKENS` after the answer.
- A model that never calls the tool still behaves exactly as before; delegation
  is additive.
- The group host prompt tells the default speaker to decompose and delegate, but
  the mechanism is the tool, not the prompt.
- Deliverables shared by a group belong in `workspace/groups/<groupId>/`.

## Evidence

- `scripts/test-handoff-restart.mjs` — 9 checks: the orphaned row settles failed, the resumed chain is aborted, a fresh chat delegates, and the receiver session is the same one.

- `src/handoffs/rules.test.ts` — 8 unit checks: the pure contract.
- `scripts/test-handoff.mjs` — 26 checks: receiver session, summary boundary,
  audit row, card lifecycle, caller run id, ledger source, non-delegating refusal.
- `scripts/test-handoff-approval.mjs` — 6 checks: the receiver's write parks, the
  approval is tagged with the asking bot, deciding from the caller side releases
  it, and the write lands.
- `scripts/test-handoff-group.mjs` — 10 checks: two groups with the same host
  and member each delegate, each handoff card lands in its own group transcript,
  and the two groups use different receiver sessions.
- `scripts/test-handoff-depth.mjs` — 8 checks: with `ask_bot` granted, the chain reaches depth 2 from a receiver's own session, a third hop is refused, and the rows carry 1 and 2.
- `scripts/test-handoff-grant.mjs` — 5 checks: an out-of-grant tool is blocked by the guard before policy or approval, and the handoff still settles.
- `scripts/test-handoff-queue.mjs` — 7 checks: two callers asking one bot are serialised; the receiver never has two turns in flight and both share its session.
- `scripts/test-handoff-cancel.mjs` — 5 checks: aborting the caller aborts the
  receiver's session and settles both the audit row and the card as `cancelled`,
  even when the receiver would still have answered.
- `scripts/test-handoff-budget.mjs` — 11 checks: an answer over the token cap
  fails as `token budget exceeded`, and a receiver that outlives the wall-clock
  budget is aborted and fails as `time budget exceeded`.