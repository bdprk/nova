import test from "node:test";
import assert from "node:assert/strict";
import { evaluateWatchdogItem, scanWatchdog } from "./watchdog.ts";

test("evaluateWatchdogItem detects idle nudge, idle fail, and repeated tool loops", () => {
  const now = 1_000_000;
  const config = { nudgeAfterMs: 60_000, failAfterMs: 180_000, maxRepeatedToolCalls: 3 };

  const healthy = evaluateWatchdogItem(
    { id: "g1", kind: "goal", status: "running", lastCheckpointAt: now - 10_000 },
    now,
    config,
  );
  assert.equal(healthy.action, "healthy");

  const nudge = evaluateWatchdogItem(
    { id: "g2", kind: "goal", status: "running", lastCheckpointAt: now - 90_000 },
    now,
    config,
  );
  assert.equal(nudge.action, "nudge");

  const fail = evaluateWatchdogItem(
    { id: "h1", kind: "handoff", status: "running", lastCheckpointAt: now - 200_000 },
    now,
    config,
  );
  assert.equal(fail.action, "fail");

  const loopNudge = evaluateWatchdogItem(
    {
      id: "h2",
      kind: "handoff",
      status: "running",
      lastCheckpointAt: now - 1_000,
      recentTools: ["read_file", "run_command", "run_command", "run_command"],
    },
    now,
    config,
  );
  assert.equal(loopNudge.action, "nudge");
  assert.match(loopNudge.reason, /run_command/);

  const loopFail = evaluateWatchdogItem(
    {
      id: "h3",
      kind: "handoff",
      status: "running",
      lastCheckpointAt: now - 1_000,
      recentTools: ["run_command", "run_command", "run_command"],
      nudgedAt: now - 5_000,
    },
    now,
    config,
  );
  assert.equal(loopFail.action, "fail");

  const flagged = scanWatchdog(
    [
      { id: "ok", kind: "goal", status: "done", lastCheckpointAt: 0 },
      { id: "bad", kind: "routine", status: "running", lastCheckpointAt: now - 200_000 },
    ],
    now,
    config,
  );
  assert.equal(flagged.length, 1);
  assert.equal(flagged[0]?.id, "bad");
});
