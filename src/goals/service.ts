import type {
  GoalBudget,
  GoalCriterion,
  GoalEvidence,
  GoalEvidenceKind,
  GoalItem,
  GoalStatus,
} from "./types.ts";
import {
  GOAL_EVIDENCE_KINDS,
  GOAL_STATUSES,
  MAX_CRITERIA,
  MAX_EVIDENCE,
} from "./types.ts";

export class GoalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GoalError";
  }
}

export type CreateGoalInput = {
  title: string;
  objective: string;
  criteria?: readonly string[];
  budget?: GoalBudget;
  conversationId?: string;
};

const TERMINAL_STATUSES: readonly GoalStatus[] = ["done", "failed", "cancelled"];

const MAX_TITLE_LENGTH = 120;
const MAX_OBJECTIVE_LENGTH = 4000;
const MAX_CRITERION_LENGTH = 300;
const MAX_TURNS = 500;
const MAX_MINUTES = 43_200;
const MAX_EVIDENCE_TEXT_LENGTH = 2000;
const MAX_DESCRIPTION_LENGTH = 300;

function requireText(value: unknown, label: string, maxLength: number): string {
  if (typeof value !== "string") {
    throw new GoalError(`${label} must be a string.`);
  }
  const text = value.trim();
  if (text.length === 0) {
    throw new GoalError(`${label} must not be empty.`);
  }
  if (text.length > maxLength) {
    throw new GoalError(`${label} must be at most ${maxLength} characters.`);
  }
  return text;
}

function optionalLimit(value: unknown, label: string, max: number): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > max) {
    throw new GoalError(`${label} must be an integer between 1 and ${max}.`);
  }
  return value;
}

function isTerminal(status: GoalStatus): boolean {
  return TERMINAL_STATUSES.includes(status);
}

function copyCriteria(criteria: readonly GoalCriterion[]): GoalCriterion[] {
  return criteria.map((criterion) => ({ ...criterion }));
}

function copyEvidence(evidence: readonly GoalEvidence[]): GoalEvidence[] {
  return evidence.map((entry) => ({ ...entry }));
}

/** Deep copy of a goal, safe to return after a durable transaction settles. */
export function cloneGoal(goal: GoalItem): GoalItem {
  return {
    ...goal,
    criteria: copyCriteria(goal.criteria),
    budget: { ...goal.budget },
    evidence: copyEvidence(goal.evidence),
  };
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export function createGoal(
  input: CreateGoalInput,
  options: { id: string; criterionIds?: readonly string[]; now: number },
): GoalItem {
  const title = requireText(input.title, "Goal title", MAX_TITLE_LENGTH);
  const objective = requireText(input.objective, "Goal objective", MAX_OBJECTIVE_LENGTH);

  if (input.criteria !== undefined && !Array.isArray(input.criteria)) {
    throw new GoalError("Goal criteria must be a list of strings.");
  }
  const rawCriteria = input.criteria ?? [];
  if (rawCriteria.length > MAX_CRITERIA) {
    throw new GoalError(`A goal can have at most ${MAX_CRITERIA} criteria.`);
  }
  const criteria: GoalCriterion[] = rawCriteria.map((text, index) => {
    const trimmed = requireText(text, `Goal criterion ${index + 1}`, MAX_CRITERION_LENGTH);
    const providedId = options.criterionIds?.[index];
    const id = typeof providedId === "string" && providedId.trim().length > 0
      ? providedId.trim()
      : `${options.id}-criterion-${index + 1}`;
    return { id, text: trimmed, done: false };
  });

  if (input.budget !== undefined && (typeof input.budget !== "object" || input.budget === null || Array.isArray(input.budget))) {
    throw new GoalError("Goal budget must be an object.");
  }
  const budget: GoalBudget = {};
  const turns = optionalLimit(input.budget?.turns, "Goal budget.turns", MAX_TURNS);
  const minutes = optionalLimit(input.budget?.minutes, "Goal budget.minutes", MAX_MINUTES);
  if (turns !== undefined) budget.turns = turns;
  if (minutes !== undefined) budget.minutes = minutes;

  const goal: GoalItem = {
    id: options.id,
    title,
    objective,
    criteria,
    budget,
    turnsUsed: 0,
    status: "active",
    evidence: [],
    createdAt: options.now,
    updatedAt: options.now,
    startedAt: options.now,
  };
  if (input.conversationId !== undefined) goal.conversationId = input.conversationId;
  return goal;
}

export function progressOf(goal: GoalItem): { done: number; total: number; percent: number } {
  const total = goal.criteria.length;
  const done = goal.criteria.filter((criterion) => criterion.done).length;
  if (total === 0) return { done, total, percent: 0 };
  const percent = Math.min(100, Math.max(0, Math.floor((done / total) * 100)));
  return { done, total, percent };
}

export function budgetState(
  goal: GoalItem,
  now: number,
): {
  turnsLeft?: number;
  minutesLeft?: number;
  exhausted: boolean;
  reason?: "turns" | "minutes";
} {
  const state: {
    turnsLeft?: number;
    minutesLeft?: number;
    exhausted: boolean;
    reason?: "turns" | "minutes";
  } = { exhausted: false };

  let turnsExhausted = false;
  if (goal.budget.turns !== undefined) {
    state.turnsLeft = Math.max(0, goal.budget.turns - goal.turnsUsed);
    turnsExhausted = state.turnsLeft === 0;
  }

  let minutesExhausted = false;
  if (goal.budget.minutes !== undefined) {
    const deadline = goal.startedAt + goal.budget.minutes * 60_000;
    state.minutesLeft = Math.max(0, Math.ceil((deadline - now) / 60_000));
    minutesExhausted = state.minutesLeft === 0;
  }

  if (turnsExhausted || minutesExhausted) {
    state.exhausted = true;
    state.reason = turnsExhausted ? "turns" : "minutes";
  }
  return state;
}

export function recordTurn(goal: GoalItem, now: number): GoalItem {
  return {
    ...cloneGoal(goal),
    turnsUsed: goal.turnsUsed + 1,
    updatedAt: now,
  };
}

export function addEvidence(
  goal: GoalItem,
  evidence: { id: string; text: string; kind: GoalEvidenceKind; at: number },
): GoalItem {
  if (goal.status !== "active" && goal.status !== "paused") {
    throw new GoalError(`Cannot add evidence to a ${goal.status} goal.`);
  }
  const text = requireText(evidence.text, "Evidence text", MAX_EVIDENCE_TEXT_LENGTH);
  if (!(GOAL_EVIDENCE_KINDS as readonly string[]).includes(evidence.kind)) {
    throw new GoalError(`Unknown evidence kind: ${String(evidence.kind)}.`);
  }
  if (typeof evidence.at !== "number" || !Number.isFinite(evidence.at)) {
    throw new GoalError("Evidence timestamp must be a finite number.");
  }

  const next = cloneGoal(goal);
  next.evidence.push({ id: evidence.id, text, kind: evidence.kind, at: evidence.at });
  while (next.evidence.length > MAX_EVIDENCE) {
    let oldestIndex = 0;
    for (let index = 1; index < next.evidence.length; index++) {
      if (next.evidence[index].at < next.evidence[oldestIndex].at) oldestIndex = index;
    }
    next.evidence.splice(oldestIndex, 1);
  }
  next.updatedAt = evidence.at;
  return next;
}

export function toggleCriterion(goal: GoalItem, criterionId: string, done: boolean, now: number): GoalItem {
  if (!goal.criteria.some((criterion) => criterion.id === criterionId)) {
    throw new GoalError(`Unknown criterion: ${criterionId}.`);
  }
  const criteria = goal.criteria.map((criterion): GoalCriterion => {
    if (criterion.id !== criterionId) return { ...criterion };
    if (done) return { ...criterion, done: true, doneAt: now };
    return { id: criterion.id, text: criterion.text, done: false };
  });
  return { ...cloneGoal(goal), criteria, updatedAt: now };
}

export function setStatus(goal: GoalItem, status: GoalStatus, now: number, note?: string): GoalItem {
  if (!(GOAL_STATUSES as readonly string[]).includes(status)) {
    throw new GoalError(`Unknown goal status: ${String(status)}.`);
  }
  const current = goal.status;
  if (isTerminal(current) && status !== current) {
    throw new GoalError(`Cannot change a ${current} goal to ${status}.`);
  }
  const canTransition =
    status === current ||
    ((current === "active" || current === "paused") &&
      (status === "active" || status === "paused" || isTerminal(status)));
  if (!canTransition) {
    throw new GoalError(`Cannot change goal status from ${current} to ${status}.`);
  }
  if (status === "done" && goal.criteria.some((criterion) => !criterion.done)) {
    throw new GoalError("Cannot complete a goal while criteria are still open.");
  }

  const next = cloneGoal(goal);
  next.status = status;
  next.updatedAt = now;
  if (isTerminal(status)) {
    next.completedAt = current === status && goal.completedAt !== undefined ? goal.completedAt : now;
  } else {
    delete next.completedAt;
  }
  if (note !== undefined) {
    const trimmed = note.trim();
    if (trimmed.length === 0) delete next.note;
    else next.note = trimmed;
  }
  return next;
}

export function describeGoal(goal: GoalItem, now: number): string {
  const progress = progressOf(goal);
  const state = budgetState(goal, now);
  const parts = [
    `- [${oneLine(goal.id)}] ${oneLine(goal.title)} — ${goal.status}`,
    `${progress.done}/${progress.total} criteria`,
  ];
  if (goal.budget.turns !== undefined) {
    parts.push(`${goal.turnsUsed}/${goal.budget.turns} turns`);
  }
  if (goal.budget.minutes !== undefined) {
    parts.push(`${state.minutesLeft ?? 0} min left`);
  }
  let line = parts.join(", ");
  const note = goal.note !== undefined ? oneLine(goal.note) : "";
  if (note.length > 0) line += ` (note: ${note})`;
  if (line.length > MAX_DESCRIPTION_LENGTH) {
    line = `${line.slice(0, MAX_DESCRIPTION_LENGTH - 1)}…`;
  }
  return line;
}

