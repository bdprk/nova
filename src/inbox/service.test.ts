import assert from "node:assert/strict";
import test from "node:test";
import type { HandoffItem } from "../docs.ts";
import { buildInbox, type InboxSource } from "./service.ts";

const now = 1_700_000_000_000;

function source(overrides: Partial<InboxSource> = {}): InboxSource {
  return {
    approvals: [],
    memoryPending: [],
    notifications: [],
    routines: [],
    goals: [],
    ...overrides,
  };
}

test("a pending approval becomes the first row", () => {
  const items = buildInbox(
    source({
      approvals: [
        {
          id: "a1",
          taskId: "1",
          conversationId: "9",
          tool: "write_file",
          summary: "notes.md",
          arguments: {},
          status: "pending",
          createdAt: now,
          expiresAt: now + 60_000,
        },
      ],
    }),
    { done: {}, snoozed: {} },
    now,
  );
  assert.equal(items.length, 1);
  assert.equal(items[0]?.kind, "approval");
});

test("a decided approval does not appear", () => {
  const items = buildInbox(
    source({
      approvals: [
        {
          id: "a1",
          taskId: "1",
          conversationId: "9",
          tool: "write_file",
          summary: "notes.md",
          arguments: {},
          status: "allowed",
          createdAt: now,
          expiresAt: now + 60_000,
        },
      ],
    }),
    { done: {}, snoozed: {} },
    now,
  );
  assert.equal(items.length, 0);
});

test("a proposed memory becomes a row", () => {
  const items = buildInbox(
    source({ memoryPending: [{ id: "m1", text: "likes dark mode", kind: "preference", scope: "account", createdAt: now }] }),
    { done: {}, snoozed: {} },
    now,
  );
  assert.equal(items[0]?.kind, "memory");
  assert.equal(items[0]?.detail, "likes dark mode");
});

test("an unread notification becomes a reminder row, a read one does not", () => {
  const notifications = [
    { id: "n1", text: "stand up", dueAt: now, createdAt: now, conversationId: "9", read: false },
    { id: "n2", text: "old", dueAt: now, createdAt: now, conversationId: "9", read: true },
  ];
  const items = buildInbox(source({ notifications }), { done: {}, snoozed: {} }, now);
  assert.equal(items.length, 1);
  assert.equal(items[0]?.detail, "stand up");
});

test("a heartbeat notification is not repeated as a work row", () => {
  const notifications = [
    { id: `heartbeat:${now}`, text: "2 个审批待确认", dueAt: now, createdAt: now, conversationId: "", read: false },
  ];
  const items = buildInbox(source({ notifications }), { done: {}, snoozed: {} }, now);
  assert.equal(items.length, 0);
});

test("a failed routine becomes a row, an active one does not", () => {
  const base = {
    id: "r1",
    conversationId: "9",
    title: "Morning",
    prompt: "do it",
    schedule: { kind: "daily" as const, time: "08:00" },
    status: "active" as const,
    createdAt: now,
    lastRunAt: now - 1_000,
  };
  const failed = buildInbox(
    source({ routines: [{ ...base, lastStatus: "failed" }] }),
    { done: {}, snoozed: {} },
    now,
  );
  assert.equal(failed.length, 1);
  assert.equal(failed[0]?.kind, "routine");
  const ok = buildInbox(source({ routines: [{ ...base, lastStatus: "done" }] }), { done: {}, snoozed: {} }, now);
  assert.equal(ok.length, 0);
});

test("a done or snoozed item is hidden until it is due", () => {
  const approvals: InboxSource["approvals"] = [
    {
      id: "a1",
      taskId: "1",
      conversationId: "9",
      tool: "write_file",
      summary: "notes.md",
      arguments: {},
      status: "pending",
      createdAt: now,
      expiresAt: now + 60_000,
    },
  ];
  assert.equal(buildInbox(source({ approvals }), { done: { "approval:a1": now }, snoozed: {} }, now).length, 0);
  assert.equal(
    buildInbox(source({ approvals }), { done: {}, snoozed: { "approval:a1": now + 60_000 } }, now).length,
    0,
  );
  assert.equal(
    buildInbox(source({ approvals }), { done: {}, snoozed: { "approval:a1": now - 1 } }, now).length,
    1,
  );
});

test("ordering puts approvals ahead of reminders and newer first inside a kind", () => {
  const items = buildInbox(
    source({
      memoryPending: [
        { id: "m1", text: "a", kind: "fact", scope: "account", createdAt: now - 100 },
        { id: "m2", text: "b", kind: "fact", scope: "account", createdAt: now },
      ],
      notifications: [{ id: "n1", text: "x", dueAt: now, createdAt: now + 1, conversationId: "", read: false }],
    }),
    { done: {}, snoozed: {} },
    now,
  );
  assert.deepEqual(items.map((item) => item.kind), ["memory", "memory", "reminder"]);
  assert.equal(items[0]?.detail, "b");
});
test("a failed handoff becomes an inbox work item, a done one does not", () => {
  const failed: HandoffItem = {
    id: "h1",
    fromConversationId: "9",
    fromBotId: "Sable",
    toBotId: "Atlas",
    toConversationId: "10",
    instruction: "research pricing",
    expectedOutput: "",
    grantedTools: [],
    depth: 1,
    status: "failed",
    error: "token budget exceeded: 5000 > 1000",
    createdAt: now,
    finishedAt: now + 5,
  };
  const done: HandoffItem = { ...failed, id: "h2", status: "done", error: undefined };
  const items = buildInbox(
    source({ handoffs: [failed, done] }),
    { done: {}, snoozed: {} },
    now,
  );
  assert.equal(items.length, 1);
  assert.equal(items[0]?.kind, "handoff");
  assert.equal(items[0]?.title, "委派未完成");
  assert.match(items[0]?.detail ?? "", /Sable → Atlas/);
  assert.equal(items[0]?.conversationId, "9");
});

test("a handoff that is still running is not yet work for the owner", () => {
  const running: HandoffItem = {
    id: "h3",
    fromConversationId: "9",
    fromBotId: "Sable",
    toBotId: "Atlas",
    toConversationId: "10",
    instruction: "research pricing",
    expectedOutput: "",
    grantedTools: [],
    depth: 1,
    status: "running",
    createdAt: now,
    finishedAt: now + 5,
  };
  assert.equal(buildInbox(source({ handoffs: [running] }), { done: {}, snoozed: {} }, now).length, 0);
});
