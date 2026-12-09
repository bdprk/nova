import type { ApprovalItem, HandoffItem, NotificationItem, RoutineItem } from "../docs.ts";
import type { GoalItem } from "../goals/types.ts";

/**
 * One thing the owner may want to act on.
 *
 * The inbox is a projection over state that is already committed, not a second
 * event stream. That is the same reason the Flight Recorder is cheap here: a
 * turn, an approval, a routine and a proposed memory are all durable records
 * already, so "what needs me" is a query rather than a write path that could
 * drift from the truth.
 */
export type InboxItem = {
  /** Stable across refreshes, so a done/snooze decision can name it. */
  id: string;
  kind: "approval" | "handoff" | "memory" | "reminder" | "routine" | "goal" | "error";
  /** One line, the thing that happened. */
  title: string;
  /** Optional supporting line. */
  detail?: string;
  /** Epoch ms it became worth the owner's attention. */
  at: number;
  /** Where to go if the client can open it. */
  conversationId?: string;
};

/** The user's own interaction state; everything else is derived. */
export type InboxState = {
  /** Items the owner dismissed, with when. */
  done: Record<string, number>;
  /** Items the owner snoozed until an epoch ms. */
  snoozed: Record<string, number>;
};

export type InboxSource = {
  approvals: readonly ApprovalItem[];
  /** Delegations; only a failed one is work the owner may need to see. */
  handoffs?: readonly HandoffItem[];
  /** Proposed memories awaiting a decision. */
  memoryPending: ReadonlyArray<{ id: string; text: string; kind: string; scope: string; createdAt: number }>;
  notifications?: readonly NotificationItem[];
  routines?: readonly RoutineItem[];
  goals?: readonly GoalItem[];
  errors?: ReadonlyArray<{ id: string; message: string; at: number }>;
};

const KIND_WEIGHT: Record<InboxItem["kind"], number> = {
  approval: 0,
  error: 1,
  handoff: 2,
  memory: 3,
  goal: 4,
  reminder: 5,
  routine: 6,
};

/**
 * Builds the inbox from committed state.
 *
 * Pure and deterministic, so a test can assert the ordering and the filtering
 * without a server. `now` decides which snoozes have expired; a snoozed item
 * that is not yet due is omitted rather than shown faded, because the inbox is
 * meant to answer "what needs me now".
 */
export function buildInbox(source: InboxSource, state: InboxState = { done: {}, snoozed: {} }, now = Date.now()): InboxItem[] {
  const items: InboxItem[] = [];

  for (const approval of source.approvals) {
    if (approval.status !== "pending") continue;
    items.push({
      id: `approval:${approval.id}`,
      kind: "approval",
      title: `需要批准：${approval.tool}`,
      detail: approval.summary,
      at: approval.createdAt,
      conversationId: approval.conversationId,
    });
  }

  for (const handoff of source.handoffs ?? []) {
    // A failed delegation is a work item: the caller reported a failure the
    // person may want to retry, but a successful one is already summarised.
    if (handoff.status !== "failed") continue;
    const at = handoff.finishedAt ?? handoff.createdAt;
    items.push({
      id: `handoff:${handoff.id}:${at}`,
      kind: "handoff",
      title: "委派未完成",
      detail: `${handoff.fromBotName ?? handoff.fromBotId} → ${handoff.toBotName ?? handoff.toBotId}: ${handoff.error || handoff.instruction}`.slice(0, 240),
      at,
      conversationId: handoff.fromConversationId,
    });
  }

  for (const memory of source.memoryPending) {
    items.push({
      id: `memory:${memory.id}`,
      kind: "memory",
      title: "记住一条？",
      detail: memory.text,
      at: memory.createdAt,
    });
  }

  for (const notification of source.notifications ?? []) {
    if (notification.read) continue;
    // A heartbeat notification is the push, not a work item: its content is
    // already the brief line above the list. Showing it again would make the
    // inbox say the same thing twice under a misleading "提醒" label.
    if (notification.id.startsWith("heartbeat:")) continue;
    items.push({
      id: `notification:${notification.id}`,
      kind: "reminder",
      title: "提醒",
      detail: notification.text,
      at: notification.createdAt,
      conversationId: notification.conversationId,
    });
  }

  for (const routine of source.routines ?? []) {
    if (routine.status !== "active" || routine.lastRunAt === undefined) continue;
    if (routine.lastStatus !== "failed" && routine.lastStatus !== "unanswered") continue;
    items.push({
      id: `routine:${routine.id}:${routine.lastRunAt}`,
      kind: "routine",
      title: `例行任务出问题：${routine.title}`,
      detail: routine.lastStatus,
      at: routine.lastRunAt,
      conversationId: routine.conversationId,
    });
  }

  for (const goal of source.goals ?? []) {
    // A goal is worth surfacing when it stopped on its own: exhausted, paused by
    // the budget, or failed. Active goals belong in the goals drawer, not here.
    if (goal.status !== "failed" && goal.status !== "paused") continue;
    items.push({
      id: `goal:${goal.id}:${goal.updatedAt}`,
      kind: "goal",
      title: `目标需要你：${goal.title}`,
      detail: goal.note,
      at: goal.updatedAt,
      ...(goal.conversationId !== undefined ? { conversationId: goal.conversationId } : {}),
    });
  }

  for (const error of source.errors ?? []) {
    items.push({
      id: `error:${error.id}`,
      kind: "error",
      title: "出错了",
      detail: error.message,
      at: error.at,
    });
  }

  return items
    .filter((item) => state.done[item.id] === undefined)
    .filter((item) => {
      const until = state.snoozed[item.id];
      return until === undefined || until <= now;
    })
    .sort((a, b) => KIND_WEIGHT[a.kind] - KIND_WEIGHT[b.kind] || b.at - a.at);
}

/** How many items are waiting, for the sidebar badge. */
export function unreadCount(items: readonly InboxItem[]): number {
  return items.length;
}