import { defineDoc, defineEntry, type JsonObject } from "@earendil-works/pi-durable";
import type { GoalItem } from "./goals/types.ts";
import type { MemoryItem } from "./memory/types.ts";

export type MemoryFact = {
  id: string;
  text: string;
  tags: string[];
  createdAt: number;
  updatedAt: number;
};

export type MemoryState = {
  facts: MemoryFact[];
  items?: MemoryItem[];
  migratedAt?: number;
};

export type ChatMeta = {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  archived: boolean;
};

export type ChatsState = {
  items: ChatMeta[];
};

export type ReminderStatus = "scheduled" | "fired" | "cancelled";

export type ReminderItem = {
  id: string;
  taskId?: string;
  text: string;
  dueAt: number;
  createdAt: number;
  status: ReminderStatus;
  firedAt?: number;
};

export type RemindersState = {
  items: ReminderItem[];
};

export type NotificationItem = {
  id: string;
  text: string;
  dueAt: number;
  createdAt: number;
  conversationId: string;
  read: boolean;
};

export type NotificationsState = {
  items: NotificationItem[];
};

export type RoutineSchedule =
  | { kind: "daily"; time: string }
  | { kind: "interval"; minutes: number }
  | { kind: "once"; at: number };

export type RoutineStatus = "active" | "cancelled" | "completed";

export type RoutineItem = {
  id: string;
  taskId?: string;
  conversationId: string;
  title: string;
  prompt: string;
  schedule: RoutineSchedule;
  status: RoutineStatus;
  createdAt: number;
  nextRunAt?: number;
  lastRunAt?: number;
  lastStatus?: string;
};

export type ReminderEntryData = {
  id: string;
  text: string;
  dueAt: number;
  createdAt: number;
  firedAt: number;
};

/** Long-term facts and preferences that survive every conversation. */
export const MemoryDoc = defineDoc<MemoryState>({
  kind: "aedot.memory",
  version: 1,
  scope: "session",
  initial: () => ({ facts: [] }),
  checkpointWhen: () => false,
});

/** Display metadata for the conversations this host created. */
export const ChatsDoc = defineDoc<ChatsState>({
  kind: "aedot.chats",
  version: 1,
  scope: "session",
  initial: () => ({ items: [] }),
  checkpointWhen: () => false,
});

/** Reminders the user scheduled, mirroring durable reminder tasks. */
export const RemindersDoc = defineDoc<RemindersState>({
  kind: "aedot.reminders",
  version: 1,
  scope: "session",
  initial: () => ({ items: [] }),
  checkpointWhen: () => false,
});

/** A small inbox of delivered reminders, so every open client can notify. */
export const NotificationsDoc = defineDoc<NotificationsState>({
  kind: "aedot.notifications",
  version: 1,
  scope: "session",
  initial: () => ({ items: [] }),
  checkpointWhen: () => false,
});

export type RoutinesState = {
  items: RoutineItem[];
};

export type ApprovalStatus = "pending" | "allowed" | "denied" | "expired";

export type ApprovalItem = {
  id: string;
  taskId: string;
  conversationId: string;
  tool: string;
  summary: string;
  arguments: JsonObject;
  status: ApprovalStatus;
  createdAt: number;
  expiresAt: number;
  decidedAt?: number;
};

export type ApprovalsState = {
  items: ApprovalItem[];
};

export type ChannelLinkItem = {
  channelId: string;
  conversationId: string;
  title: string;
  createdAt: number;
  updatedAt: number;
};

export type ChannelLinksState = {
  items: ChannelLinkItem[];
};

/** Durable routines: prompts the agent runs on a schedule, posting into a conversation. */
export const RoutinesDoc = defineDoc<RoutinesState>({
  kind: "aedot.routines",
  version: 1,
  scope: "session",
  initial: () => ({ items: [] }),
  checkpointWhen: () => false,
});

/** Durable approvals for tools that change files the user already has. */
export const ApprovalsDoc = defineDoc<ApprovalsState>({
  kind: "aedot.approvals",
  version: 1,
  scope: "session",
  initial: () => ({ items: [] }),
  checkpointWhen: () => false,
});

/** One durable aedot conversation per IM channel for single-user mode. */
export const ChannelLinksDoc = defineDoc<ChannelLinksState>({
  kind: "aedot.channel-links",
  version: 1,
  scope: "session",
  initial: () => ({ items: [] }),
  checkpointWhen: () => false,
});

/** Transcript entry written when a reminder fires, in the conversation that created it. */
export const ReminderEntry = defineEntry<ReminderEntryData>("app.reminder");

export type RoutineEntryData = {
  id: string;
  title: string;
  prompt: string;
  runAt: number;
};

/** Transcript entry that starts a routine run. */
export const RoutineEntry = defineEntry<RoutineEntryData>("app.routine");

export type GoalsState = {
  items: GoalItem[];
};

/**
 * Long-running objectives. A goal is a durable promise: objective, explicit
 * completion criteria, a turn/time budget, and the evidence gathered along the
 * way. It is deliberately smaller than a task graph: the agent works inside a
 * normal conversation and the goal only tracks the contract.
 */
export const GoalsDoc = defineDoc<GoalsState>({
  kind: "aedot.goals",
  version: 1,
  scope: "session",
  initial: () => ({ items: [] }),
  checkpointWhen: () => false,
});

export type GoalTurnData = {
  id: string;
  title: string;
  at: number;
  /** Set on the entry written when a goal reaches a new status. */
  status?: string;
  /** Short closing note, when the agent supplied one. */
  note?: string;
};

/** Transcript entry written when a goal starts or is re-entered. */
export const GoalEntry = defineEntry<GoalTurnData>("app.goal");
