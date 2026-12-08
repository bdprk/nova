export type GoalStatus = "active" | "paused" | "done" | "failed" | "cancelled";

export type GoalCriterion = { id: string; text: string; done: boolean; doneAt?: number };

export type GoalBudget = { turns?: number; minutes?: number };   // either may be omitted = unlimited

export type GoalEvidenceKind = "note" | "link" | "file" | "check";
export type GoalEvidence = { id: string; text: string; kind: GoalEvidenceKind; at: number };

export type GoalItem = {
  id: string;
  title: string;
  objective: string;
  criteria: GoalCriterion[];
  budget: GoalBudget;
  turnsUsed: number;
  status: GoalStatus;
  evidence: GoalEvidence[];
  conversationId?: string;
  createdAt: number;
  updatedAt: number;
  startedAt: number;
  completedAt?: number;
  note?: string;           // free-form closing note / failure reason
};

export const GOAL_STATUSES: readonly GoalStatus[] = ["active", "paused", "done", "failed", "cancelled"];

export const GOAL_EVIDENCE_KINDS: readonly GoalEvidenceKind[] = ["note", "link", "file", "check"];

export const MAX_GOALS = 100;
export const MAX_EVIDENCE = 50;
export const MAX_CRITERIA = 20;
