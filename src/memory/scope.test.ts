import assert from "node:assert/strict";
import test from "node:test";
import { filterMemoryItems, isVisibleTo, viewerFromQuery } from "./service.ts";
import { resolveWriteScope } from "./viewer.ts";
import type { MemoryItem, MemoryScope, MemoryViewer } from "./types.ts";

let sequence = 0;
function item(scope: MemoryScope, owner: { conversationId?: string; botId?: string; groupId?: string } = {}): MemoryItem {
  sequence += 1;
  return {
    id: `m${sequence}`,
    text: `memory ${sequence}`,
    kind: "fact",
    scope,
    tags: [],
    source: "user",
    confidence: 1,
    createdAt: 1_000,
    updatedAt: 1_000,
    useCount: 0,
    revision: 1,
    ...owner,
  };
}

const now = 10_000;

test("account memory is visible to every viewer, including one with no identity", () => {
  const account = item("account");
  assert.equal(isVisibleTo(account, {}), true);
  assert.equal(isVisibleTo(account, { conversationId: "c1" }), true);
  assert.equal(isVisibleTo(account, { conversationId: "c2", botId: "b2", groupId: "g2" }), true);
});

test("a bot's private memory is invisible to another bot", () => {
  const sablePrivate = item("bot", { botId: "sable" });
  assert.equal(isVisibleTo(sablePrivate, { botId: "sable" }), true);
  assert.equal(isVisibleTo(sablePrivate, { botId: "atlas" }), false);
  // No bot resolved means no bot memory: the narrow default, not a wide one.
  assert.equal(isVisibleTo(sablePrivate, { conversationId: "c1" }), false);
});

test("a bot memory with no owner is never visible, because nothing can claim it", () => {
  const orphan = item("bot");
  assert.equal(isVisibleTo(orphan, { botId: "sable" }), false);
  assert.equal(isVisibleTo(orphan, {}), false);
});

test("a group's memory stays inside that group", () => {
  const desk = item("group", { groupId: "desk" });
  assert.equal(isVisibleTo(desk, { groupId: "desk" }), true);
  assert.equal(isVisibleTo(desk, { groupId: "launch" }), false);
  assert.equal(isVisibleTo(desk, { conversationId: "c1" }), false);
});

test("a conversation memory stays inside that conversation", () => {
  const thread = item("conversation", { conversationId: "c7" });
  assert.equal(isVisibleTo(thread, { conversationId: "c7" }), true);
  assert.equal(isVisibleTo(thread, { conversationId: "c8" }), false);
  assert.equal(isVisibleTo(thread, {}), false);
});

test("the drawer path sees everything only when it asks to be unscoped", () => {
  const all = [item("account"), item("bot", { botId: "a" }), item("group", { groupId: "g" }), item("conversation", { conversationId: "c" })];
  assert.equal(filterMemoryItems(all, { scoped: false }, now).length, 4);
  // Scoped, with a full identity: account + its own bot + its own group + its own chat.
  const viewer: MemoryViewer = { conversationId: "c", botId: "a", groupId: "g" };
  assert.equal(filterMemoryItems(all, { scoped: true, ...viewer }, now).length, 4);
  // Scoped, with only a conversation: account + that chat.
  assert.equal(filterMemoryItems(all, { scoped: true, conversationId: "c" }, now).length, 2);
  // Scoped, with nothing: account only.
  assert.equal(filterMemoryItems(all, { scoped: true }, now).length, 1);
});

test("scoping is the default, so a caller that forgets to opt out is not exposed", () => {
  const all = [item("account"), item("bot", { botId: "a" })];
  assert.equal(filterMemoryItems(all, {}, now).length, 1);
});

test("a scope filter and a viewer compose: asking for bot scope with no bot returns nothing", () => {
  const all = [item("account"), item("bot", { botId: "a" })];
  assert.equal(filterMemoryItems(all, { scoped: true, scope: "bot" }, now).length, 0);
  assert.equal(filterMemoryItems(all, { scoped: true, scope: "bot", botId: "a" }, now).length, 1);
});

test("bot A's private memory never appears in a bot B recall", () => {
  const a = item("bot", { botId: "a", conversationId: "ca" });
  const b = item("bot", { botId: "b", conversationId: "cb" });
  const forB = filterMemoryItems([a, b], { scoped: true, botId: "b", conversationId: "cb" }, now);
  assert.deepEqual(forB.map((row) => row.id), [b.id]);
});

test("group A's shared memory never appears in group B", () => {
  const groupA = item("group", { groupId: "a" });
  const groupB = item("group", { groupId: "b" });
  const forB = filterMemoryItems([groupA, groupB], { scoped: true, groupId: "b", conversationId: "cb" }, now);
  assert.deepEqual(forB.map((row) => row.id), [groupB.id]);
});

test("viewerFromQuery turns an opt-out into no viewer at all", () => {
  assert.equal(viewerFromQuery({ scoped: false, botId: "a" }), undefined);
  assert.deepEqual(viewerFromQuery({ scoped: true, botId: "a", groupId: "g", conversationId: "c" }), {
    conversationId: "c",
    botId: "a",
    groupId: "g",
  });
});

test("a write with an owner present keeps the requested scope", () => {
  const viewer: MemoryViewer = { conversationId: "c1", botId: "sable", groupId: "desk" };
  assert.deepEqual(resolveWriteScope("bot", viewer), { scope: "bot", narrowed: false, botId: "sable" });
  assert.deepEqual(resolveWriteScope("group", viewer), { scope: "group", narrowed: false, groupId: "desk" });
  assert.deepEqual(resolveWriteScope("conversation", viewer), {
    scope: "conversation",
    narrowed: false,
    conversationId: "c1",
  });
  assert.deepEqual(resolveWriteScope("account", viewer), { scope: "account", narrowed: false });
});

test("a write with no owner widens to account and says so", () => {
  // No bot bound: a bot-scoped memory would be invisible to everyone, so it is
  // widened rather than silently lost.
  assert.deepEqual(resolveWriteScope("bot", { conversationId: "c1" }), { scope: "account", narrowed: true });
  assert.deepEqual(resolveWriteScope("group", { conversationId: "c1" }), { scope: "account", narrowed: true });
});

test("an unknown or missing requested scope is account", () => {
  assert.deepEqual(resolveWriteScope(undefined, {}), { scope: "account", narrowed: false });
  assert.deepEqual(resolveWriteScope("global", {}), { scope: "account", narrowed: false });
  assert.deepEqual(resolveWriteScope("nonsense", {}), { scope: "account", narrowed: false });
});
test("a pending memory is invisible to recall even when its scope is visible", () => {
  const proposal = { ...item("account"), pending: true };
  assert.equal(filterMemoryItems([proposal], {}, now).length, 0);
  // It is visible only when the caller explicitly asks for pending items, which
  // the drawer does and a turn does not.
  assert.equal(filterMemoryItems([proposal], { includePending: true }, now).length, 1);
});

test("a pending memory in a visible bot scope is still not recallable", () => {
  const proposal = { ...item("bot", { botId: "sable" }), pending: true };
  assert.equal(filterMemoryItems([proposal], { scoped: true, botId: "sable" }, now).length, 0);
});

test("accepting a proposal is just clearing the flag, not changing its identity", () => {
  const proposal = { ...item("account"), pending: true };
  assert.equal(filterMemoryItems([proposal], {}, now).length, 0);
  const accepted = { ...proposal, pending: undefined };
  assert.equal(filterMemoryItems([accepted], {}, now).length, 1);
  assert.equal(accepted.id, proposal.id);
});
