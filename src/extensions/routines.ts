import { randomUUID } from "node:crypto";
import { AssistantEntry, defineExtension, defineTask, defineTool, section } from "@earendil-works/pi-durable";
import { int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { NotificationsDoc, RoutineEntry, RoutinesDoc, type RoutineItem, type RoutineSchedule } from "../docs.ts";

export type RoutineInput = {
  id: string;
  conversationId: number;
  title: string;
  prompt: string;
  schedule: RoutineSchedule;
  createdAt: number;
  firstRunAt: number;
};

type RoutineCheckpoint =
  | { phase: "wait"; nextRunAt: number }
  | { phase: "run"; nextRunAt: number };

function formatTime(timestamp: number): string {
  return new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(new Date(timestamp));
}

function parseClock(time: string): { hour: number; minute: number } | undefined {
  const match = /^(\d{1,2}):(\d{2})$/.exec(time.trim());
  if (!match) return undefined;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return undefined;
  return { hour, minute };
}

export function nextRunAt(schedule: RoutineSchedule, from: number): number | undefined {
  if (schedule.kind === "once") return schedule.at;
  if (schedule.kind === "interval") return from + schedule.minutes * 60_000;
  const clock = parseClock(schedule.time);
  if (!clock) return undefined;
  const next = new Date(from);
  next.setHours(clock.hour, clock.minute, 0, 0);
  if (next.getTime() <= from + 5_000) next.setDate(next.getDate() + 1);
  return next.getTime();
}

export function validateSchedule(schedule: RoutineSchedule, now: number): string | undefined {
  if (schedule.kind === "interval") {
    if (!Number.isInteger(schedule.minutes) || schedule.minutes < 5 || schedule.minutes > 10_080) {
      return "Interval must be between 5 and 10080 minutes.";
    }
  } else if (schedule.kind === "daily") {
    if (!parseClock(schedule.time)) return "Daily time must be HH:MM.";
  } else if (schedule.kind === "once") {
    if (!Number.isFinite(schedule.at) || schedule.at <= now) return "The one-time run must be in the future.";
  } else {
    return "Unknown schedule kind.";
  }
  return undefined;
}

export function describeSchedule(schedule: RoutineSchedule): string {
  if (schedule.kind === "interval") return `every ${schedule.minutes} min`;
  if (schedule.kind === "daily") return `daily at ${schedule.time}`;
  return `once at ${formatTime(schedule.at)}`;
}

function assistantText(entry: { model?: readonly { role: string; content: unknown }[] } | undefined): string {
  const message = entry?.model?.[0];
  if (!message || message.role !== "assistant" || !Array.isArray(message.content)) return "";
  return (message.content as Array<{ type: string; text?: string }>)
    .filter((block) => block.type === "text")
    .map((block) => block.text ?? "")
    .join("");
}

/**
 * One durable routine. Between runs it holds no process: the sleep is stored
 * and resumed after a restart. A run submits a deterministic request ID, so a
 * crash between submission and answer never runs the prompt twice.
 */
export const RoutineTask = defineTask<RoutineInput, RoutineCheckpoint, { id: string; lastStatus: string }>({
  name: "aedot.routine",
  version: 1,
  initial: (input) => ({ phase: "wait", nextRunAt: input.firstRunAt }),
  phases: {
    wait: async (task, runtime, context) => {
      const state = await runtime.snapshot(RoutinesDoc, context);
      const item = state?.items.find((candidate) => candidate.id === task.input.id);
      if (item?.status === "cancelled") {
        await runtime.commit(
          () => ({ status: "terminal", outcome: { status: "aborted", reason: "cancelled" } }),
          context,
        );
        return;
      }
      await runtime.sleepUntil(task.state.checkpoint.nextRunAt, { phase: "run", nextRunAt: task.state.checkpoint.nextRunAt }, context);
    },
    run: async (task, runtime, context) => {
      const now = runtime.now();
      const state = await runtime.snapshot(RoutinesDoc, context);
      const item = state?.items.find((candidate) => candidate.id === task.input.id);
      if (item?.status === "cancelled") {
        await runtime.commit(
          () => ({ status: "terminal", outcome: { status: "aborted", reason: "cancelled" } }),
          context,
        );
        return;
      }
      const conversation = await runtime.conversation(runtime.conversationId, context);
      if (!conversation) {
        await runtime.commit(async (tx) => {
          const doc = await tx.doc(RoutinesDoc);
          const row = doc.items.find((candidate) => candidate.id === task.input.id);
          if (row) {
            row.status = "cancelled";
            row.lastStatus = "conversation_missing";
          }
          return { status: "terminal", outcome: { status: "completed", result: { id: task.input.id, lastStatus: "conversation_missing" } } };
        }, context);
        return;
      }

      const runAt = task.state.checkpoint.nextRunAt;
      const submission = await conversation.submit(
        {
          type: "input",
          content: task.input.prompt,
          requestId: `aedot.routine:${task.input.id}:${runAt}`,
          entry: {
            kind: RoutineEntry.kind,
            data: { id: task.input.id, title: task.input.title, prompt: task.input.prompt, runAt },
          },
        },
        context,
      );
      const settled = await submission.wait(context);
      let answer = "";
      let lastStatus: string = settled.status;
      if (settled.status === "done" && settled.type === "input") {
        const entry = await runtime.entry(AssistantEntry, settled.answer, context);
        answer = assistantText(entry);
      } else if (settled.status === "unanswered") {
        lastStatus = settled.reason;
      }

      const next = nextRunAt(task.input.schedule, Math.max(now, Date.now()));
      await runtime.commit(async (tx) => {
        const doc = await tx.doc(RoutinesDoc);
        const row = doc.items.find((candidate) => candidate.id === task.input.id);
        if (row) {
          row.lastRunAt = now;
          row.lastStatus = lastStatus;
          if (row.status === "active") {
            row.nextRunAt = task.input.schedule.kind === "once" ? undefined : next;
            if (task.input.schedule.kind === "once") row.status = "completed";
          }
        }
        const notifications = await tx.doc(NotificationsDoc);
        const notificationId = `${task.input.id}:${runAt}`;
        if (!notifications.items.some((entry) => entry.id === notificationId)) {
          notifications.items.unshift({
            id: notificationId,
            text: `${task.input.title}${answer ? ` — ${answer.replace(/\s+/g, " ").slice(0, 120)}` : ""}`,
            dueAt: now,
            createdAt: now,
            conversationId: String(runtime.conversationId),
            read: false,
          });
          if (notifications.items.length > 50) notifications.items.length = 50;
        }
        if (task.input.schedule.kind === "once") {
          return { status: "terminal", outcome: { status: "completed", result: { id: task.input.id, lastStatus } } };
        }
        const until = next ?? now + 60_000;
        return { status: "sleeping", until, checkpoint: { phase: "run", nextRunAt: until } };
      }, context);
    },
  },
  abort: async (task, runtime, context) => {
    await runtime.commit(async (tx) => {
      const doc = await tx.doc(RoutinesDoc);
      const row = doc.items.find((candidate) => candidate.id === task.input.id);
      if (row && row.status === "active") row.status = "cancelled";
      return { status: "terminal", outcome: { status: "aborted", reason: "cancelled" } };
    }, context);
  },
});

function activeSummary(items: readonly RoutineItem[], now: number): string {
  const active = items.filter((item) => item.status === "active").sort((a, b) => (a.nextRunAt ?? 0) - (b.nextRunAt ?? 0));
  if (active.length === 0) return "No active routines.";
  return active
    .map((item) => `- ${item.title} (${describeSchedule(item.schedule)})${item.nextRunAt ? `, next ${formatTime(item.nextRunAt)}` : ""}`)
    .join("\n");
}

export const RoutineExtension = defineExtension({
  name: "aedot-routines",
  tasks: [RoutineTask],
  sections: [
    section("routines", async (input, context) => {
      const state = await input.read.snapshot(RoutinesDoc, context);
      return [
        "Routines are prompts you run on a schedule into this conversation.",
        "Use schedule_routine when the user wants a recurring brief, check-in, or repeated task.",
        "Each run posts a visible message in the conversation and a notification when it finishes.",
        activeSummary(state?.items ?? [], Date.now()),
      ].join("\n");
    }),
  ],
  tools: [
    defineTool({
      name: "schedule_routine",
      description:
        "Schedule a durable routine: a prompt that runs automatically on a daily or interval schedule (or once), posting its result into this conversation. Use for recurring briefs, check-ins, and repeated tasks. The first run time is returned.",
      parameters: obj({
        title: str({ description: "Short name shown in the routines list.", minLength: 1, maxLength: 80 }),
        prompt: str({
          description:
            "The instruction the agent runs each time. Write it as a complete, self-contained request, for example 'Summarize my open reminders and today's priorities.'",
          minLength: 1,
          maxLength: 4000,
        }),
        frequency: oneOf(["daily", "interval", "once"]),
        time: opt(str({ description: "For daily: local time HH:MM, for example 08:30." })),
        minutes: opt(int({ minimum: 5, maximum: 10_080, description: "For interval: minutes between runs." })),
        at: opt(str({ description: "For once: ISO 8601 timestamp with timezone." })),
      }),
      replay: "safe",
      execute: async (args, api, context) => {
        const now = api.now();
        let schedule: RoutineSchedule;
        if (args.frequency === "daily") {
          if (!args.time) return { isError: true, output: [{ type: "text", text: "daily needs `time` HH:MM." }] };
          schedule = { kind: "daily", time: args.time.trim() };
        } else if (args.frequency === "interval") {
          if (args.minutes === undefined) return { isError: true, output: [{ type: "text", text: "interval needs `minutes`." }] };
          schedule = { kind: "interval", minutes: args.minutes };
        } else {
          if (!args.at) return { isError: true, output: [{ type: "text", text: "once needs `at`." }] };
          const at = Date.parse(args.at);
          if (!Number.isFinite(at)) return { isError: true, output: [{ type: "text", text: `Could not parse time: ${args.at}` }] };
          schedule = { kind: "once", at };
        }
        const problem = validateSchedule(schedule, now);
        if (problem) return { isError: true, output: [{ type: "text", text: problem }] };
        const firstRunAt = nextRunAt(schedule, now + 1_000);
        if (firstRunAt === undefined) return { isError: true, output: [{ type: "text", text: "Could not compute the first run." }] };
        const id = randomUUID();
        const input: RoutineInput = {
          id,
          conversationId: Number(api.conversationId),
          title: args.title.trim(),
          prompt: args.prompt.trim(),
          schedule,
          createdAt: now,
          firstRunAt,
        };
        const taskId = await api.createTask(RoutineTask, input, {
          ownership: { kind: "conversation" },
          background: true,
          key: `routine-${id}`,
        }, context);
        await api.commit(async (tx) => {
          const doc = await tx.doc(RoutinesDoc);
          if (!doc.items.some((item) => item.id === id)) {
            doc.items.push({
              id,
              taskId: String(taskId),
              conversationId: String(api.conversationId),
              title: input.title,
              prompt: input.prompt,
              schedule,
              status: "active",
              createdAt: now,
              nextRunAt: firstRunAt,
            });
          }
        }, context);
        return {
          output: [
            {
              type: "text",
              text: `Routine "${input.title}" scheduled (${describeSchedule(schedule)}). Next run: ${formatTime(firstRunAt)}. [${id}]`,
            },
          ],
          details: { id, firstRunAt, taskId: String(taskId) },
        };
      },
    }),
    defineTool({
      name: "list_routines",
      description: "List scheduled routines and their next runs.",
      parameters: obj({}),
      execute: async (_args, api, context) => {
        const state = await api.snapshot(RoutinesDoc, context);
        const items = state?.items ?? [];
        if (items.length === 0) return { output: [{ type: "text", text: "No routines scheduled." }] };
        const lines = items
          .slice()
          .sort((a, b) => (a.nextRunAt ?? 0) - (b.nextRunAt ?? 0))
          .map(
            (item) =>
              `- [${item.id}] ${item.title} — ${item.status}, ${describeSchedule(item.schedule)}${item.nextRunAt ? `, next ${formatTime(item.nextRunAt)}` : ""}`,
          );
        return { output: [{ type: "text", text: lines.join("\n") }], details: { count: items.length } };
      },
    }),
    defineTool({
      name: "cancel_routine",
      description: "Cancel a scheduled routine by its ID.",
      parameters: obj({ id: str({ description: "Routine ID from list_routines." }) }),
      replay: "safe",
      execute: async (args, api, context) => {
        let cancelled = false;
        await api.commit(async (tx) => {
          const doc = await tx.doc(RoutinesDoc);
          const item = doc.items.find((candidate) => candidate.id === args.id.trim());
          if (item && item.status === "active") {
            item.status = "cancelled";
            cancelled = true;
          }
        }, context);
        return cancelled
          ? { output: [{ type: "text", text: "Routine cancelled." }], details: { cancelled } }
          : { isError: true, output: [{ type: "text", text: `No active routine with id ${args.id}.` }], details: { cancelled } };
      },
    }),
  ],
});