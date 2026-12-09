# ADR 002 — Heartbeat is a pure decision over committed state

- Status: accepted
- Date: 2026-12-09
- Spike: `src/heartbeat.test.ts` (8 assertions, offline)

## Context

nova should feel like it works for the person even when the window is closed.
The plan calls for a "heartbeat": a periodic, low-cost check that notices things
the owner has not asked about yet — reminders coming due, approvals waiting, a
proposed memory, a routine that failed.

The naive implementation is a cron that calls the model every N minutes and
pushes whatever it invents. That burns tokens to say nothing, and worse, it
makes the agent's "initiative" unpredictable and untestable.

## Decision

1. **The decision is a pure function** (`src/heartbeat.ts`): given a snapshot of
   counters and a clock, it returns `{fire, reason, worth}`. It has no I/O, so a
   test asserts every branch without a server.
2. **The host only gathers numbers and writes the notification.** `AgentHost.heartbeat()`
   collects the same brief the inbox shows, plus today's spend from the usage
   ledger, and — when the rule fires — writes exactly one unread notification.
3. **Three guards keep it quiet:** a quiet-hours window (default 23–8), a daily
   spend cap (default $0.30), and an interval floor so a second look within the
   same window stays silent with reason `checked recently`.
4. **No model call.** The heartbeat never starts a run. If nothing is worth
   saying it costs nothing; that is the whole point of a heartbeat over a cron.

## The knobs

| Knob | Default | Meaning |
| --- | --- | --- |
| `NOVA_HEARTBEAT_ENABLED` | true | Run the check at all |
| `NOVA_HEARTBEAT_INTERVAL_MS` | 30 min | Minimum gap between two checks |
| `NOVA_QUIET_HOURS_START` / `_END` | 23 / 8 | Local hours to stay silent; equal values disable |
| `NOVA_HEARTBEAT_BUDGET_USD` | 0.30 | Daily proactive spend cap |

## Why not cron with a generated message

- **Cost.** A model call every N minutes with nothing to say is pure waste; the
  budget cap would be exhausted by silence.
- **Auditability.** A pure rule explains itself: `GET /api/heartbeat` reports the
  config, today's spend, the last check and what it would decide right now.
- **Failure mode.** A model-generated reminder can hallucinate urgency; a count
  of due reminders cannot.

## Consequences

- The notification the heartbeat writes is a projection of counters, not a new
  source of truth. It lives in the same `nova.notifications` doc the inbox reads.
- `POST /api/heartbeat` runs the same decision manually for the settings panel
  and for tests; a manual run cannot tell a different story from the scheduler.
- The remaining P1.5 work — a narrative brief and "want me to do this at 8 every
  day?" routine suggestions — needs the model and is deliberately left out of
  this slice.

## Evidence

- `src/heartbeat.test.ts`: quiet hours wrap midnight, nothing-new silence,
  fire when something waits, budget stops, interval floor, disabled never fires,
  line summarises the counters.
- `scripts/test-inbox.mjs`: a real server fires, a second check is silent with
  `checked recently`, and one unread notification is written; the status endpoint
  reports its config.
- UI: the inbox drawer shows the heartbeat line and a "check now" button
  (55/55 checks).