import { randomUUID } from "node:crypto";
import { defineExtension, defineTask, defineTool, section } from "@earendil-works/pi-durable";
import { int, obj, opt, str } from "@earendil-works/pi-schema";
import { NotificationsDoc, ReminderEntry, RemindersDoc, type ReminderItem } from "../docs.ts";

export type ReminderInput = {
  id: string;
  text: string;
  dueAt: number;
  createdAt: number;
};

type ReminderCheckpoint = { phase: "wait" } | { phase: "deliver" };
type ReminderResult = { id: string; text: string; firedAt: number };

const MAX_REMINDERS = 200;
const MAX_NOTIFICATIONS = 50;

function formatTime(timestamp: number): string {
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(timestamp));
}

/**
 * One durable reminder. The wait phase holds no process; the Harness stores the
 * sleep and resumes this task when the clock reaches `dueAt`, also after a
 * restart. Delivery is a passive transcript write, so it never starts a model
 * run by itself.
 */
export const ReminderTask = defineTask<ReminderInput, ReminderCheckpoint, ReminderResult>({
  name: "aedot.reminder",
  version: 1,
  initial: () => ({ phase: "wait" }),
  phases: {
    wait: (task, runtime, context) => runtime.sleepUntil(task.input.dueAt, { phase: "deliver" }, context),
    deliver: async (task, runtime, context) => {
      const now = runtime.now();
      const conversation = await runtime.conversation(runtime.conversationId, context);
      await runtime.commit(async (tx) => {
        const reminders = await tx.doc(RemindersDoc);
        const item = reminders.items.find((candidate) => candidate.id === task.input.id);
        const shouldDeliver = item === undefined || item.status === "scheduled";
        if (item && item.status === "scheduled") {
          item.status = "fired";
          item.firedAt = now;
          item.taskId = String(task.id);
        }
        if (shouldDeliver) {
          const notifications = await tx.doc(NotificationsDoc);
          if (!notifications.items.some((entry) => entry.id === task.input.id)) {
            notifications.items.unshift({
              id: task.input.id,
              text: task.input.text,
              dueAt: task.input.dueAt,
              createdAt: task.input.createdAt,
              conversationId: String(runtime.conversationId),
              read: false,
            });
            if (notifications.items.length > MAX_NOTIFICATIONS) {
              notifications.items.length = MAX_NOTIFICATIONS;
            }
          }
          if (conversation) {
            await conversation.admit(tx, {
              type: "write",
              entry: {
                kind: ReminderEntry.kind,
                data: {
                  id: task.input.id,
                  text: task.input.text,
                  dueAt: task.input.dueAt,
                  createdAt: task.input.createdAt,
                  firedAt: now,
                },
              },
            });
          }
        }
        return { status: "terminal", outcome: { status: "completed", result: { id: task.input.id, text: task.input.text, firedAt: now } } };
      }, context);
    },
  },
  abort: async (_task, runtime, context) => {
    await runtime.commit(
      () => ({ status: "terminal", outcome: { status: "aborted" } }),
      context,
    );
  },
});

function scheduledSummary(items: readonly ReminderItem[], now: number): string {
  const upcoming = items
    .filter((item) => item.status === "scheduled" && item.dueAt > now)
    .sort((a, b) => a.dueAt - b.dueAt)
    .slice(0, 5);
  if (upcoming.length === 0) return "No upcoming reminders.";
  return `Upcoming reminders:\n${upcoming.map((item) => `- ${formatTime(item.dueAt)} — ${item.text} [${item.id}]`).join("\n")}`;
}

export const ReminderExtension = defineExtension({
  name: "aedot-reminders",
  tasks: [ReminderTask],
  sections: [
    section("reminders", async (input, context) => {
      const state = await input.read.snapshot(RemindersDoc, context);
      return [
        "You can schedule durable reminders on this machine with the remind tool.",
        "Reminders fire into this conversation even if it is closed, and survive restarts.",
        "When the user mentions a time or a future task, offer to set a reminder instead of merely acknowledging it.",
        "The current local time is provided in the now section; use it to resolve relative times.",
        scheduledSummary(state?.items ?? [], Date.now()),
      ].join("\n");
    }),
  ],
  tools: [
    defineTool({
      name: "remind",
      description:
        "Schedule a durable reminder that fires into this conversation at a specific time, even if the app was closed or restarted. Pass exactly one of `at` (ISO 8601 with timezone) or `in_minutes` (relative minutes). Confirm the resolved local time in your reply.",
      parameters: obj({
        text: str({ description: "What to remind the user about.", minLength: 1, maxLength: 500 }),
        at: opt(str({ description: "Absolute time, ISO 8601 such as 2026-12-05T09:00:00+08:00." })),
        in_minutes: opt(int({ minimum: 1, maximum: 525_600, description: "Minutes from now, for a relative reminder." })),
      }),
      replay: "safe",
      execute: async (args, api, context) => {
        if ((args.at === undefined) === (args.in_minutes === undefined)) {
          return {
            isError: true,
            output: [{ type: "text", text: "Pass exactly one of `at` or `in_minutes`." }],
          };
        }
        const now = api.now();
        let dueAt: number;
        if (args.at !== undefined) {
          dueAt = Date.parse(args.at);
          if (!Number.isFinite(dueAt)) {
            return { isError: true, output: [{ type: "text", text: `Could not parse time: ${args.at}` }] };
          }
        } else {
          dueAt = now + (args.in_minutes ?? 0) * 60_000;
        }
        if (dueAt <= now + 1_000) {
          return { isError: true, output: [{ type: "text", text: "The reminder time must be in the future." }] };
        }
        if (dueAt > now + 10 * 365 * 24 * 60 * 60 * 1_000) {
          return { isError: true, output: [{ type: "text", text: "The reminder time is more than ten years away." }] };
        }
        const id = randomUUID();
        const input: ReminderInput = { id, text: args.text.trim(), dueAt, createdAt: now };
        const taskId = await api.createTask(ReminderTask, input, {
          ownership: { kind: "conversation" },
          background: true,
          key: `reminder-${id}`,
        }, context);
        await api.commit(async (tx) => {
          const reminders = await tx.doc(RemindersDoc);
          if (!reminders.items.some((item) => item.id === id)) {
            reminders.items.push({ id, taskId: String(taskId), text: input.text, dueAt, createdAt: now, status: "scheduled" });
            if (reminders.items.length > MAX_REMINDERS) {
              const firstScheduled = reminders.items.findIndex((item) => item.status === "scheduled");
              reminders.items.splice(Math.max(0, firstScheduled), 1);
            }
          }
        }, context);
        return {
          output: [
            {
              type: "text",
              text: `Reminder set for ${formatTime(dueAt)}: ${input.text} [${id}]`,
            },
          ],
          details: { id, dueAt, taskId: String(taskId) },
        };
      },
    }),
    defineTool({
      name: "list_reminders",
      description: "List upcoming reminders and the last few delivered or cancelled ones.",
      parameters: obj({}),
      execute: async (_args, api, context) => {
        const state = await api.snapshot(RemindersDoc, context);
        const items = state?.items ?? [];
        const now = api.now();
        const upcoming = items.filter((item) => item.status === "scheduled").sort((a, b) => a.dueAt - b.dueAt);
        const recent = items
          .filter((item) => item.status !== "scheduled")
          .sort((a, b) => (b.firedAt ?? b.dueAt) - (a.firedAt ?? a.dueAt))
          .slice(0, 5);
        const lines = [
          upcoming.length === 0
            ? "No upcoming reminders."
            : `Upcoming:\n${upcoming.map((item) => `- ${formatTime(item.dueAt)} — ${item.text} [${item.id}]`).join("\n")}`,
          recent.length === 0
            ? ""
            : `Recent:\n${recent.map((item) => `- ${item.status} ${formatTime(item.firedAt ?? item.dueAt)} — ${item.text}`).join("\n")}`,
        ].filter(Boolean);
        return { output: [{ type: "text", text: lines.join("\n\n") }], details: { upcoming: upcoming.length } };
      },
    }),
    defineTool({
      name: "cancel_reminder",
      description: "Cancel a scheduled reminder by its ID.",
      parameters: obj({ id: str({ description: "Reminder ID from remind or list_reminders." }) }),
      replay: "safe",
      execute: async (args, api, context) => {
        let cancelled = false;
        await api.commit(async (tx) => {
          const reminders = await tx.doc(RemindersDoc);
          const item = reminders.items.find((candidate) => candidate.id === args.id.trim());
          if (item && item.status === "scheduled") {
            item.status = "cancelled";
            cancelled = true;
          }
        }, context);
        return cancelled
          ? { output: [{ type: "text", text: "Reminder cancelled." }], details: { cancelled } }
          : { isError: true, output: [{ type: "text", text: `No scheduled reminder with id ${args.id}.` }], details: { cancelled } };
      },
    }),
  ],
});