import assert from "node:assert/strict";
import { test } from "node:test";
import {
  addEvidence,
  budgetState,
  createGoal,
  describeGoal,
  GoalError,
  progressOf,
  recordTurn,
  setStatus,
  toggleCriterion,
} from "./service.ts";
import { MAX_EVIDENCE } from "./types.ts";
import type { GoalItem } from "./types.ts";

const NOW = 1_000_000;

function makeGoal(overrides: Partial<GoalItem> = {}): GoalItem {
  return {
    ...createGoal(
      {
        title: "Ship the goals module",
        objective: "Add deterministic goal domain logic.",
        criteria: ["types compile", "tests pass", "docs updated"],
      },
      { id: "goal-1", criterionIds: ["c-1", "c-2", "c-3"], now: NOW },
    ),
    ...overrides,
  };
}

test("createGoal builds an active goal with no progress", () => {
  const goal = createGoal(
    {
      title: "  Ship the goals module  ",
      objective: " Add deterministic goal domain logic. ",
      criteria: [" types compile ", "tests pass", "docs updated"],
      budget: { turns: 20, minutes: 60 },
      conversationId: "conv-1",
    },
    { id: "goal-1", criterionIds: ["c-1", "c-2", "c-3"], now: NOW },
  );

  assert.equal(goal.id, "goal-1");
  assert.equal(goal.title, "Ship the goals module");
  assert.equal(goal.objective, "Add deterministic goal domain logic.");
  assert.equal(goal.status, "active");
  assert.equal(goal.turnsUsed, 0);
  assert.deepEqual(goal.evidence, []);
  assert.deepEqual(goal.budget, { turns: 20, minutes: 60 });
  assert.deepEqual(
    goal.criteria.map((criterion) => criterion.id),
    ["c-1", "c-2", "c-3"],
  );
  assert.equal(goal.criteria[0].text, "types compile");
  assert.equal(goal.criteria[0].done, false);
  assert.equal(goal.conversationId, "conv-1");
  assert.equal(goal.createdAt, NOW);
  assert.equal(goal.updatedAt, NOW);
  assert.equal(goal.startedAt, NOW);
  assert.equal(goal.completedAt, undefined);
  assert.deepEqual(progressOf(goal), { done: 0, total: 3, percent: 0 });
});

test("createGoal generates stable criterion ids when none are supplied", () => {
  const goal = createGoal({ title: "T", objective: "O", criteria: ["a", "b"] }, { id: "g", now: NOW });
  assert.deepEqual(
    goal.criteria.map((criterion) => criterion.id),
    ["g-criterion-1", "g-criterion-2"],
  );
});

test("createGoal reports a zero percent total when there are no criteria", () => {
  const goal = createGoal({ title: "T", objective: "O" }, { id: "g", now: NOW });
  assert.deepEqual(progressOf(goal), { done: 0, total: 0, percent: 0 });
  assert.deepEqual(goal.budget, {});
});

test("createGoal rejects invalid input with GoalError", () => {
  const base = { title: "T", objective: "O" };
  const options = { id: "g", now: NOW };

  assert.throws(() => createGoal({ ...base, title: "   " }, options), GoalError);
  assert.throws(() => createGoal({ ...base, title: "x".repeat(121) }, options), GoalError);
  assert.throws(() => createGoal({ ...base, objective: "" }, options), GoalError);
  assert.throws(() => createGoal({ ...base, objective: "x".repeat(4001) }, options), GoalError);
  assert.throws(() => createGoal({ ...base, budget: { turns: 0 } }, options), GoalError);
  assert.throws(() => createGoal({ ...base, budget: { turns: 1.5 } }, options), GoalError);
  assert.throws(() => createGoal({ ...base, budget: { turns: 501 } }, options), GoalError);
  assert.throws(() => createGoal({ ...base, budget: { minutes: 99_999 } }, options), GoalError);
  assert.throws(
    () => createGoal({ ...base, budget: [] as unknown as { turns?: number } }, options),
    GoalError,
  );
  assert.throws(() => createGoal({ ...base, criteria: ["ok", " "] }, options), GoalError);
  assert.throws(() => createGoal({ ...base, criteria: ["x".repeat(301)] }, options), GoalError);
  assert.throws(
    () => createGoal({ ...base, criteria: Array.from({ length: 21 }, (_, index) => `c${index}`) }, options),
    GoalError,
  );
});

test("recordTurn is immutable and increments turnsUsed", () => {
  const goal = makeGoal();
  const next = recordTurn(goal, NOW + 1_000);

  assert.equal(next.turnsUsed, 1);
  assert.equal(next.updatedAt, NOW + 1_000);
  assert.equal(next.status, "active");
  assert.equal(goal.turnsUsed, 0);
  assert.equal(goal.updatedAt, NOW);
  assert.equal(recordTurn(next, NOW + 2_000).turnsUsed, 2);
  assert.equal(next.turnsUsed, 1);
});

test("budgetState reports turn exhaustion at the limit", () => {
  const goal = makeGoal({ budget: { turns: 2 }, turnsUsed: 1 });
  const before = budgetState(goal, NOW);
  assert.equal(before.turnsLeft, 1);
  assert.equal(before.exhausted, false);
  assert.equal(before.reason, undefined);

  const atLimit = budgetState({ ...goal, turnsUsed: 2 }, NOW);
  assert.equal(atLimit.turnsLeft, 0);
  assert.equal(atLimit.exhausted, true);
  assert.equal(atLimit.reason, "turns");

  const overLimit = budgetState({ ...goal, turnsUsed: 5 }, NOW);
  assert.equal(overLimit.turnsLeft, 0);
  assert.equal(overLimit.exhausted, true);
});

test("budgetState reports minute exhaustion and rounds up remaining minutes", () => {
  const goal = makeGoal({ budget: { minutes: 10 } });
  assert.equal(budgetState(goal, NOW).minutesLeft, 10);
  assert.equal(budgetState(goal, NOW + 60_000).minutesLeft, 9);
  assert.equal(budgetState(goal, NOW + 90_000).minutesLeft, 9);

  const exhausted = budgetState(goal, NOW + 10 * 60_000);
  assert.equal(exhausted.minutesLeft, 0);
  assert.equal(exhausted.exhausted, true);
  assert.equal(exhausted.reason, "minutes");

  const overdue = budgetState(goal, NOW + 60 * 60_000);
  assert.equal(overdue.minutesLeft, 0);
  assert.equal(overdue.exhausted, true);
});

test("budgetState prefers the turns reason when both limits are reached", () => {
  const goal = makeGoal({ budget: { turns: 1, minutes: 5 }, turnsUsed: 1 });
  const state = budgetState(goal, NOW + 5 * 60_000);
  assert.equal(state.turnsLeft, 0);
  assert.equal(state.minutesLeft, 0);
  assert.equal(state.exhausted, true);
  assert.equal(state.reason, "turns");
});

test("budgetState leaves unset limits undefined", () => {
  const state = budgetState(makeGoal(), NOW);
  assert.equal(state.turnsLeft, undefined);
  assert.equal(state.minutesLeft, undefined);
  assert.equal(state.exhausted, false);
  assert.equal(state.reason, undefined);
});

test("toggleCriterion round-trips doneAt and never mutates its input", () => {
  const goal = makeGoal();
  const on = toggleCriterion(goal, "c-2", true, NOW + 5_000);

  assert.equal(on.criteria[1].done, true);
  assert.equal(on.criteria[1].doneAt, NOW + 5_000);
  assert.equal(on.updatedAt, NOW + 5_000);
  assert.equal(goal.criteria[1].done, false);
  assert.equal(goal.criteria[1].doneAt, undefined);
  assert.equal(goal.updatedAt, NOW);
  assert.equal(progressOf(on).done, 1);

  const off = toggleCriterion(on, "c-2", false, NOW + 9_000);
  assert.equal(off.criteria[1].done, false);
  assert.equal("doneAt" in off.criteria[1], false);
  assert.equal(off.criteria[1].doneAt, undefined);
  assert.equal(off.updatedAt, NOW + 9_000);
  assert.equal(on.criteria[1].done, true);
  assert.equal(progressOf(off).done, 0);
});

test("toggleCriterion rejects an unknown criterion id", () => {
  assert.throws(() => toggleCriterion(makeGoal(), "missing", true, NOW), GoalError);
});

test("progressOf rounds the percentage down", () => {
  const goal = makeGoal();
  const one = toggleCriterion(goal, "c-1", true, NOW);
  assert.deepEqual(progressOf(one), { done: 1, total: 3, percent: 33 });
  const two = toggleCriterion(one, "c-2", true, NOW);
  assert.deepEqual(progressOf(two), { done: 2, total: 3, percent: 66 });
  const three = toggleCriterion(two, "c-3", true, NOW);
  assert.deepEqual(progressOf(three), { done: 3, total: 3, percent: 100 });
});

test("setStatus refuses done while criteria are open", () => {
  assert.throws(() => setStatus(makeGoal(), "done", NOW + 1), GoalError);
});

test("setStatus allows done once every criterion is complete and sets completedAt", () => {
  let goal = makeGoal();
  for (const id of ["c-1", "c-2", "c-3"]) goal = toggleCriterion(goal, id, true, NOW + 100);

  const done = setStatus(goal, "done", NOW + 500);
  assert.equal(done.status, "done");
  assert.equal(done.completedAt, NOW + 500);
  assert.equal(done.updatedAt, NOW + 500);
  assert.equal(goal.status, "active");
  assert.equal(goal.completedAt, undefined);
});

test("setStatus allows done for a goal without criteria", () => {
  const goal = createGoal({ title: "T", objective: "O" }, { id: "g", now: NOW });
  assert.equal(setStatus(goal, "done", NOW + 1).status, "done");
});

test("setStatus supports active and paused round-trips", () => {
  const goal = makeGoal();
  const paused = setStatus(goal, "paused", NOW + 10);
  assert.equal(paused.status, "paused");
  assert.equal(paused.completedAt, undefined);
  const resumed = setStatus(paused, "active", NOW + 20);
  assert.equal(resumed.status, "active");
  assert.equal(resumed.completedAt, undefined);
  assert.equal(goal.status, "active");
});

test("setStatus records a note and failure reason", () => {
  const failed = setStatus(makeGoal(), "failed", NOW + 10, "  budget ran out  ");
  assert.equal(failed.status, "failed");
  assert.equal(failed.note, "budget ran out");
  assert.equal(failed.completedAt, NOW + 10);
});

test("setStatus refuses to leave a terminal status", () => {
  const cancelled = setStatus(makeGoal(), "cancelled", NOW + 10);
  assert.equal(cancelled.status, "cancelled");
  for (const status of ["active", "paused", "done", "failed"] as const) {
    assert.throws(() => setStatus(cancelled, status, NOW + 20), GoalError);
  }
  assert.equal(setStatus(cancelled, "cancelled", NOW + 20).completedAt, NOW + 10);
});

test("addEvidence appends immutably", () => {
  const goal = makeGoal();
  const next = addEvidence(goal, { id: "e-1", text: "ran the suite", kind: "note", at: NOW + 5 });
  assert.equal(next.evidence.length, 1);
  assert.deepEqual(next.evidence[0], { id: "e-1", text: "ran the suite", kind: "note", at: NOW + 5 });
  assert.equal(goal.evidence.length, 0);
});

test("addEvidence caps at MAX_EVIDENCE and drops the oldest entry", () => {
  let goal = makeGoal();
  for (let index = 0; index < MAX_EVIDENCE; index++) {
    goal = addEvidence(goal, { id: `e-${index}`, text: `note ${index}`, kind: "note", at: NOW + index });
  }
  assert.equal(goal.evidence.length, MAX_EVIDENCE);
  assert.equal(goal.evidence[0].id, "e-0");

  const capped = addEvidence(goal, { id: "newest", text: "latest", kind: "check", at: NOW + 10_000 });
  assert.equal(capped.evidence.length, MAX_EVIDENCE);
  assert.equal(capped.evidence[0].id, "e-1");
  assert.equal(capped.evidence[capped.evidence.length - 1].id, "newest");
  assert.equal(goal.evidence.length, MAX_EVIDENCE);
});

test("addEvidence rejects invalid text and finished goals", () => {
  const goal = makeGoal();
  assert.throws(() => addEvidence(goal, { id: "e", text: "  ", kind: "note", at: NOW }), GoalError);
  assert.throws(() => addEvidence(goal, { id: "e", text: "x".repeat(2001), kind: "note", at: NOW }), GoalError);

  const done = setStatus(
    goal.criteria.reduce((current, criterion) => toggleCriterion(current, criterion.id, true, NOW), goal),
    "done",
    NOW + 1,
  );
  assert.throws(() => addEvidence(done, { id: "e", text: "late", kind: "note", at: NOW + 2 }), GoalError);
  assert.throws(() => addEvidence(setStatus(goal, "cancelled", NOW + 1), { id: "e", text: "late", kind: "note", at: NOW + 2 }), GoalError);
});

test("describeGoal contains the id, status, and criteria fraction", () => {
  const goal = makeGoal({ budget: { turns: 20, minutes: 60 }, turnsUsed: 4, note: "on track" });
  const line = describeGoal(goal, NOW + 48 * 60_000);

  assert.ok(line.includes("[goal-1]"));
  assert.ok(line.includes("Ship the goals module"));
  assert.ok(line.includes("active"));
  assert.ok(line.includes("0/3 criteria"));
  assert.ok(line.includes("4/20 turns"));
  assert.ok(line.includes("12 min left"));
  assert.ok(line.includes("(note: on track)"));
  assert.ok(line.length <= 300);
});

test("describeGoal omits unset budget fragments", () => {
  const line = describeGoal(createGoal({ title: "T", objective: "O", criteria: ["a"] }, { id: "g", now: NOW }), NOW);
  assert.equal(line, "- [g] T — active, 0/1 criteria");
});

test("describeGoal truncates to 300 characters", () => {
  const goal = makeGoal({ title: "x".repeat(120), note: "y".repeat(2_000) });
  const line = describeGoal(goal, NOW);
  assert.equal(line.length, 300);
  assert.ok(line.endsWith("…"));
});
