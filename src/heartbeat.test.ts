import assert from "node:assert/strict";
import test from "node:test";
import { decideHeartbeat, heartbeatLine, isQuietHour, type HeartbeatConfig, type HeartbeatInput } from "./heartbeat.ts";

const config: HeartbeatConfig = {
  enabled: true,
  intervalMs: 30 * 60_000,
  quietStart: 23,
  quietEnd: 8,
  dailyBudgetUsd: 0.3,
};

function input(overrides: Partial<HeartbeatInput> = {}): HeartbeatInput {
  return {
    now: new Date(2026, 11, 9, 12, 0, 0).getTime(),
    remindersDue: 0,
    approvalsPending: 0,
    memoryPending: 0,
    routinesFailed: 0,
    spentTodayUsd: 0,
    lastHeartbeatAt: 0,
    ...overrides,
  };
}

test("quiet hours wrap across midnight", () => {
  assert.equal(isQuietHour(23, config), true);
  assert.equal(isQuietHour(2, config), true);
  assert.equal(isQuietHour(7, config), true);
  assert.equal(isQuietHour(8, config), false);
  assert.equal(isQuietHour(12, config), false);
});

test("a heartbeat with nothing to say stays silent", () => {
  const decision = decideHeartbeat(input(), config);
  assert.equal(decision.fire, false);
  assert.equal(decision.reason, "nothing new");
});

test("a heartbeat fires when something needs attention", () => {
  const decision = decideHeartbeat(input({ approvalsPending: 1 }), config);
  assert.equal(decision.fire, true);
  assert.match(decision.reason, /need attention/);
});

test("a heartbeat in quiet hours stays silent", () => {
  const decision = decideHeartbeat(input({ approvalsPending: 1, now: new Date(2026, 11, 9, 2, 0, 0).getTime() }), config);
  assert.equal(decision.fire, false);
  assert.equal(decision.reason, "quiet hours");
});

test("a heartbeat stops when the daily budget is exhausted", () => {
  const decision = decideHeartbeat(input({ approvalsPending: 1, spentTodayUsd: 0.3 }), config);
  assert.equal(decision.fire, false);
  assert.equal(decision.reason, "daily budget exhausted");
});

test("a heartbeat checks at most once per interval", () => {
  const now = new Date(2026, 11, 9, 12, 0, 0).getTime();
  const decision = decideHeartbeat(input({ approvalsPending: 1, now, lastHeartbeatAt: now - 60_000 }), config);
  assert.equal(decision.fire, false);
  assert.equal(decision.reason, "checked recently");
});

test("a disabled heartbeat never fires", () => {
  const decision = decideHeartbeat(input({ approvalsPending: 1 }), { ...config, enabled: false });
  assert.equal(decision.fire, false);
  assert.equal(decision.reason, "heartbeat disabled");
});

test("the line summarizes what needs attention", () => {
  const line = heartbeatLine(input({ remindersDue: 2, approvalsPending: 1, memoryPending: 3, routinesFailed: 1 }));
  assert.match(line, /2 个提醒到期/);
  assert.match(line, /1 个审批待确认/);
  assert.match(line, /3 条记忆待确认/);
  assert.match(line, /1 个例行任务出错/);
});