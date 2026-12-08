import { test } from "node:test";
import assert from "node:assert/strict";
import { isDue } from "./scheduler.ts";

const now = 1_800_000_000_000;

function record(state: Record<string, unknown>): string {
  return JSON.stringify({
    id: 1,
    conversationId: 1,
    kind: "nova.reminder",
    version: 1,
    input: { dueAt: now + 60_000 },
    state,
    background: true,
    abortRequested: false,
  });
}

test("a pending task is due immediately", () => {
  assert.equal(isDue(record({ status: "pending", checkpoint: { phase: "wait" } }), now), true);
});

test("a running task is due immediately", () => {
  assert.equal(isDue(record({ status: "running", checkpoint: { phase: "wait" } }), now), true);
});

test("a sleeping task is due once state.until has passed", () => {
  assert.equal(
    isDue(record({ status: "sleeping", checkpoint: { phase: "deliver" }, until: now - 1 }), now),
    true,
  );
  assert.equal(
    isDue(record({ status: "sleeping", checkpoint: { phase: "deliver" }, until: now }), now),
    true,
  );
});

test("a sleeping task is not due before state.until", () => {
  assert.equal(
    isDue(record({ status: "sleeping", checkpoint: { phase: "deliver" }, until: now + 1 }), now),
    false,
  );
});

test("a sleeping task without until waits for a signal", () => {
  assert.equal(isDue(record({ status: "sleeping", checkpoint: { phase: "deliver" } }), now), false);
});

test("a waiting task is not due until its signal arrives", () => {
  assert.equal(isDue(record({ status: "waiting", on: ["approval"] }), now), false);
});

test("the top-level input.dueAt is not mistaken for a wake time", () => {
  // Regression: the first implementation read `dueAt` off the record root and
  // would wake a sleeping task at its creation deadline instead of state.until.
  assert.equal(isDue(record({ status: "sleeping", checkpoint: { phase: "wait" } }), now), false);
});

test("malformed records are never due", () => {
  assert.equal(isDue("not json", now), false);
  assert.equal(isDue("null", now), false);
  assert.equal(isDue(JSON.stringify({ state: null }), now), false);
});
