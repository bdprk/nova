import { randomUUID } from "node:crypto";
import { defineExtension, defineTool, section, type JsonObject } from "@earendil-works/pi-durable";
import { arr, bool, int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { GoalEntry, GoalsDoc, type GoalsState } from "../docs.ts";
import {
  GoalError,
  addEvidence,
  budgetState,
  createGoal,
  describeGoal,
  progressOf,
  recordTurn,
  setStatus,
  toggleCriterion,
} from "../goals/service.ts";
import type { GoalEvidenceKind, GoalItem, GoalStatus } from "../goals/types.ts";
import { GOAL_EVIDENCE_KINDS, GOAL_STATUSES, MAX_GOALS } from "../goals/types.ts";

const SECTION_GOALS = 20;

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errorResult(message: string) {
  return { isError: true as const, output: [{ type: "text" as const, text: message }] };
}

function activeItems(items: readonly GoalItem[]): GoalItem[] {
  return items.filter((item) => item.status === "active" || item.status === "paused");
}

function sectionText(items: readonly GoalItem[], now: number): string {
  const open = activeItems(items);
  const guidance = [
    "Goals are durable objectives with explicit completion criteria and a budget.",
    "Call create_goal when the user asks for something that spans several turns and has a checkable end state.",
    "Call note_goal_turn(id) at the start of each turn you spend working on a goal; the budget is enforced on that counter.",
    "Call complete_criterion when a criterion is demonstrably satisfied, add_goal_evidence for the proof, and finish_goal when the work is done, blocked, or abandoned.",
    "Do not invent criteria the user did not imply, and do not mark a goal done while any criterion is open.",
  ].join(" ");
  if (open.length === 0) return `${guidance}\n\nNo active goals.`;
  const shown = open.slice(0, SECTION_GOALS);
  const lines = shown.map((goal) => describeGoal(goal, now));
  if (open.length > shown.length) lines.push(`- ... and ${open.length - shown.length} more; call list_goals() to see all.`);
  return `${guidance}\n\nActive goals:\n${lines.join("\n")}`;
}

export const GoalsExtension = defineExtension({
  name: "aedot-goals",
  sections: [
    section("goals", async (input, context) => {
      const state = await input.read.snapshot(GoalsDoc, context);
      return sectionText(state?.items ?? [], Date.now());
    }),
  ],
  tools: [
    defineTool({
      name: "create_goal",
      description:
        "Create a durable goal: an objective the user wants pursued across turns, with explicit completion criteria and an optional turn or time budget. Use it for multi-step work with a checkable end state, not for one-off questions.",
      parameters: obj({
        title: str({ description: "Short name shown in the goal list.", minLength: 1, maxLength: 120 }),
        objective: str({
          description: "What must be true when this goal is done. Write it as a concrete, verifiable statement.",
          minLength: 1,
          maxLength: 4000,
        }),
        criteria: opt(
          arr(str({ minLength: 1, maxLength: 300 }), {
            maxItems: 20,
            description: "Ordered checklist. Each item must be independently verifiable.",
          }),
        ),
        turns: opt(int({ minimum: 1, maximum: 500, description: "Maximum agent turns to spend." })),
        minutes: opt(int({ minimum: 1, maximum: 43_200, description: "Maximum wall-clock minutes." })),
      }),
      replay: "safe",
      execute: async (args, api, context) => {
        const now = api.now();
        const state = await api.snapshot(GoalsDoc, context);
        const items = state?.items ?? [];
        if (activeItems(items).length >= MAX_GOALS) {
          return errorResult(`Too many active goals (limit ${MAX_GOALS}). Finish or cancel one first.`);
        }
        const id = randomUUID();
        const criterionIds = (args.criteria ?? []).map(() => randomUUID());
        let goal: GoalItem;
        try {
          goal = createGoal(
            {
              title: args.title,
              objective: args.objective,
              criteria: args.criteria ?? [],
              budget: {
                ...(args.turns !== undefined ? { turns: args.turns } : {}),
                ...(args.minutes !== undefined ? { minutes: args.minutes } : {}),
              },
              conversationId: String(api.conversationId),
            },
            { id, criterionIds, now },
          );
        } catch (error) {
          if (error instanceof GoalError) return errorResult(error.message);
          throw error;
        }
        await api.commit(async (tx) => {
          const doc = await tx.doc(GoalsDoc);
          if (doc.items.some((item) => item.id === goal.id)) return;
          doc.items.push(goal);
          await tx.appendEntry(GoalEntry, api.conversationId, {
            data: { id: goal.id, title: goal.title, at: now, status: goal.status },
          });
        }, context);
        return {
          output: [
            {
              type: "text",
              text: `Goal created [${goal.id}] "${goal.title}" with ${goal.criteria.length} criteria.\n${goal.criteria
                .map((criterion, index) => `${index + 1}. [${criterion.id}] ${criterion.text}`)
                .join("\n")}`,
            },
          ],
          details: { id: goal.id, criteria: goal.criteria.length },
        };
      },
    }),
    defineTool({
      name: "list_goals",
      description: "List goals with their status, criteria progress, budget use, and evidence count.",
      parameters: obj({
        include_finished: opt(bool({ description: "Also list done, failed, and cancelled goals." })),
      }),
      execute: async (args, api, context) => {
        const state = await api.snapshot(GoalsDoc, context);
        const items = state?.items ?? [];
        const selected = args.include_finished ? items : activeItems(items);
        if (selected.length === 0) {
          return { output: [{ type: "text", text: "No goals." }], details: { count: 0 } };
        }
        const now = api.now();
        const lines = selected.map((goal) => describeGoal(goal, now));
        return { output: [{ type: "text", text: lines.join("\n") }], details: { count: selected.length } };
      },
    }),
    defineTool({
      name: "note_goal_turn",
      description:
        "Record that one agent turn was spent working on a goal. Call this once per turn while a goal is active so the budget stays accurate.",
      parameters: obj({
        id: str({ description: "Goal id from list_goals() or create_goal()." }),
      }),
      replay: "safe",
      execute: async (args, api, context) => {
        const id = args.id.trim();
        let message = `No goal with id ${id}.`;
        let details: JsonObject = { id, updated: false };
        await api.commit(async (tx) => {
          const doc = await tx.doc(GoalsDoc);
          const goal = doc.items.find((item) => item.id === id);
          if (!goal) return;
          const next = recordTurn(goal, api.now());
          Object.assign(goal, next);
          const budget = budgetState(goal, api.now());
          const progress = progressOf(goal);
          message = `Turn ${goal.turnsUsed} recorded for "${goal.title}" (${progress.done}/${progress.total} criteria).${
            budget.exhausted ? " Budget exhausted: stop working and report back with the evidence you have." : ""
          }`;
          details = { id, updated: true, turnsUsed: goal.turnsUsed, exhausted: budget.exhausted };
        }, context);
        return { output: [{ type: "text", text: message }], details };
      },
    }),
    defineTool({
      name: "complete_criterion",
      description:
        "Mark one completion criterion of a goal as satisfied or not. Only mark it satisfied when you can point at concrete evidence.",
      parameters: obj({
        id: str({ description: "Goal id." }),
        criterion_id: str({ description: "Criterion id shown by create_goal() or list_goals()." }),
        done: bool({ description: "True to mark it satisfied, false to reopen it." }),
      }),
      replay: "safe",
      execute: async (args, api, context) => {
        const id = args.id.trim();
        let message = `No goal with id ${id}.`;
        let failed = false;
        let details: JsonObject = { id, updated: false };
        await api.commit(async (tx) => {
          const doc = await tx.doc(GoalsDoc);
          const goal = doc.items.find((item) => item.id === id);
          if (!goal) return;
          try {
            const next = toggleCriterion(goal, args.criterion_id.trim(), args.done, api.now());
            Object.assign(goal, next);
            const progress = progressOf(goal);
            message = `Criterion updated. "${goal.title}" is at ${progress.done}/${progress.total} (${progress.percent}%).`;
            details = { id, updated: true, ...progress };
          } catch (error) {
            failed = true;
            message = messageOf(error);
          }
        }, context);
        return failed
          ? errorResult(message)
          : { output: [{ type: "text", text: message }], details };
      },
    }),
    defineTool({
      name: "add_goal_evidence",
      description:
        "Attach one piece of evidence to a goal: a check result, a file path, a link, or a short note. Evidence is what makes a finished goal auditable.",
      parameters: obj({
        id: str({ description: "Goal id." }),
        text: str({ description: "The evidence itself, stated so a reader can verify it.", minLength: 1, maxLength: 2000 }),
        kind: opt(oneOf(GOAL_EVIDENCE_KINDS, { description: "Evidence kind (default note)." })),
      }),
      replay: "safe",
      execute: async (args, api, context) => {
        const id = args.id.trim();
        let message = `No goal with id ${id}.`;
        let failed = false;
        let details: JsonObject = { id, updated: false };
        await api.commit(async (tx) => {
          const doc = await tx.doc(GoalsDoc);
          const goal = doc.items.find((item) => item.id === id);
          if (!goal) return;
          try {
            const next = addEvidence(goal, {
              id: randomUUID(),
              text: args.text,
              kind: (args.kind ?? "note") as GoalEvidenceKind,
              at: api.now(),
            });
            Object.assign(goal, next);
            message = `Evidence recorded for "${goal.title}" (${goal.evidence.length} total).`;
            details = { id, updated: true, evidence: goal.evidence.length };
          } catch (error) {
            failed = true;
            message = messageOf(error);
          }
        }, context);
        return failed
          ? errorResult(message)
          : { output: [{ type: "text", text: message }], details };
      },
    }),
    defineTool({
      name: "finish_goal",
      description:
        "Move a goal to done, failed, cancelled, paused, or back to active. Marking it done requires every criterion to be satisfied first.",
      parameters: obj({
        id: str({ description: "Goal id." }),
        status: oneOf(["done", "failed", "cancelled", "paused", "active"] as const, { description: "Target status." }),
        note: opt(str({ description: "Short closing note or reason, shown in the goal list.", maxLength: 1000 })),
      }),
      replay: "safe",
      execute: async (args, api, context) => {
        const id = args.id.trim();
        const now = api.now();
        let message = `No goal with id ${id}.`;
        let failed = false;
        let details: JsonObject = { id, updated: false };
        await api.commit(async (tx) => {
          const doc = await tx.doc(GoalsDoc);
          const goal = doc.items.find((item) => item.id === id);
          if (!goal) return;
          const previous = goal.status;
          try {
            const next = setStatus(goal, args.status as GoalStatus, now, args.note);
            Object.assign(goal, next);
            message = `Goal "${goal.title}" is now ${goal.status}.`;
            details = { id, updated: true, status: goal.status };
            if (goal.status !== previous) {
              await tx.appendEntry(GoalEntry, api.conversationId, {
                data: {
                  id: goal.id,
                  title: goal.title,
                  at: now,
                  status: goal.status,
                  ...(goal.note !== undefined ? { note: goal.note } : {}),
                },
              });
            }
          } catch (error) {
            failed = true;
            message = messageOf(error);
          }
        }, context);
        return failed
          ? errorResult(message)
          : { output: [{ type: "text", text: message }], details };
      },
    }),
  ],
});

export { GoalEntry };
