import assert from "node:assert/strict";
import { test } from "node:test";
import type { Harness } from "@earendil-works/pi-durable";
import { BotSessionsDoc, ChatsDoc, HandoffsDoc, type HandoffItem } from "../docs.ts";
import { HandoffService, PROCESS_BOOT_ID } from "./service.ts";

/**
 * Session identity is durable.
 *
 * The in-memory map is only a cache. If a restart forgot the recorded session,
 * every delegation would silently start a new conversation and the receiver's
 * context would be lost — exactly the property "long-lived bot session" claims.
 * These tests drive the service against a fake harness that remembers documents
 * but not the map.
 */

type Bot = { id: string; name: string; description: string; provider?: string; modelId?: string };

function fakeHarness(state: {
  sessions: Array<{ botId: string; groupId?: string; conversationId: string }>;
  create: (botId: string) => number;
}) {
  // Doc tokens are opaque values in the harness, not records with a `.kind`
  // field; keying by identity is what the real snapshot does.
  const docs = new Map<unknown, unknown>([
    [BotSessionsDoc, { items: state.sessions }],
    [ChatsDoc, { items: [] }],
  ]);
  const created: number[] = [];
  const harness = {
    snapshot: async (token: unknown) => docs.get(token),
    conversation: async (id: number) => (id === 7 || id > 40 ? { id } : undefined),
    createConversation: async () => {
      const id = state.create("new");
      created.push(id);
      return { id };
    },
    commit: async (change: (tx: unknown) => Promise<unknown>) => {
      const tx = {
        doc: async (token: unknown) => {
          if (!docs.has(token)) docs.set(token, { items: [] });
          return docs.get(token);
        },
        appendEntry: async () => undefined,
      };
      return change(tx);
    },
  };
  return { harness: harness as unknown as Harness, created, docs };
}

function serviceFor(harness: Harness, bot: Bot = { id: "b1", name: "Atlas", description: "researcher" }) {
  return new HandoffService({
    harness,
    context: {} as never,
    bots: {
      bots: async () => [bot],
      requireBot: async (id) => (id === bot.id ? bot : undefined),
    },
    setup: { providerId: "openai", modelId: "gpt" },
  });
}

test("a recorded session is reused after a restart, not recreated", async () => {
  const fake = fakeHarness({
    sessions: [{ botId: "b1", conversationId: "7" }],
    create: () => {
      throw new Error("must not create");
    },
  });
  const service = serviceFor(fake.harness);
  const id = await service.sessionFor("b1");
  assert.equal(id, 7);
  assert.deepEqual(fake.created, []);
});

test("a missing session is created once and recorded", async () => {
  let next = 40;
  const fake = fakeHarness({
    sessions: [],
    create: () => ++next,
  });
  const service = serviceFor(fake.harness);
  const first = await service.sessionFor("b1");
  const second = await service.sessionFor("b1");
  assert.equal(first, second);
  assert.deepEqual(fake.created, [41]);
  const sessions = fake.docs.get(BotSessionsDoc) as { items: Array<{ botId: string; conversationId: string }> };
  assert.equal(sessions.items.at(-1)?.conversationId, "41");
});

test("the same bot in two groups gets two sessions", async () => {
  let next = 50;
  const fake = fakeHarness({
    sessions: [],
    create: () => ++next,
  });
  const service = serviceFor(fake.harness);
  const desk = await service.sessionFor("b1", "g-desk");
  const lab = await service.sessionFor("b1", "g-lab");
  const deskAgain = await service.sessionFor("b1", "g-desk");
  assert.notEqual(desk, lab);
  assert.equal(deskAgain, desk);
  assert.deepEqual(fake.created, [51, 52]);
});

test("the direct session and a group session are separate", async () => {
  let next = 60;
  const fake = fakeHarness({
    sessions: [],
    create: () => ++next,
  });
  const service = serviceFor(fake.harness);
  const direct = await service.sessionFor("b1");
  const grouped = await service.sessionFor("b1", "g-desk");
  assert.notEqual(direct, grouped);
});

test("cancellation walks the whole handoff chain", async () => {
  const rows: HandoffItem[] = [
    {
      id: "h1", fromConversationId: "1", fromBotId: "b1", toBotId: "b2", toConversationId: "10", bootId: PROCESS_BOOT_ID,
      instruction: "first", expectedOutput: "", grantedTools: [], depth: 1, status: "running", createdAt: 1,
    },
    {
      id: "h2", fromConversationId: "10", fromBotId: "b2", toBotId: "b3", toConversationId: "11", bootId: PROCESS_BOOT_ID,
      instruction: "nested", expectedOutput: "", grantedTools: [], depth: 2, status: "running", createdAt: 2,
    },
  ];
  const docs = new Map<unknown, unknown>([
    [HandoffsDoc, { items: rows }],
    [ChatsDoc, { items: [] }],
    [BotSessionsDoc, { items: [] }],
  ]);
  const aborted: number[] = [];
  const harness = {
    snapshot: async (token: unknown) => docs.get(token),
    conversation: async (id: number) => ({
      abort: async () => {
        aborted.push(id);
        return "aborted";
      },
    }),
    commit: async (change: (tx: unknown) => Promise<unknown>) =>
      change({
        doc: async (token: unknown) => docs.get(token),
        appendEntry: async () => undefined,
      }),
    createConversation: async () => ({ id: 99 }),
  };
  const service = new HandoffService({
    harness: harness as never,
    context: {} as never,
    bots: { bots: async () => [], requireBot: async () => undefined },
    setup: { providerId: "openai", modelId: "gpt" },
  });
  await service.cancelForCaller("1");
  const saved = docs.get(HandoffsDoc) as { items: HandoffItem[] };
  assert.deepEqual(saved.items.map((row) => row.status), ["cancelled", "cancelled"]);
  assert.deepEqual(aborted.sort((a, b) => a - b), [10, 11]);
});


test("a restart settles rows a dead process left running", async () => {
  const rows: HandoffItem[] = [
    {
      id: "stale", fromConversationId: "1", fromBotId: "b1", toBotId: "b2", toConversationId: "10",
      instruction: "gone", expectedOutput: "", grantedTools: [], depth: 1, status: "running", createdAt: 1,
    },
    {
      id: "settled", fromConversationId: "1", fromBotId: "b1", toBotId: "b2", toConversationId: "10",
      instruction: "done", expectedOutput: "", grantedTools: [], depth: 1, status: "done", createdAt: 1, finishedAt: 2,
    },
  ];
  const fake = fakeHarness({ sessions: [], create: () => 40 });
  fake.docs.set(HandoffsDoc, { items: rows });
  const service = serviceFor(fake.harness);
  const count = await service.reconcileStale();
  assert.equal(count, 1);
  const saved = fake.docs.get(HandoffsDoc) as { items: HandoffItem[] };
  assert.deepEqual(saved.items.map((row) => row.status), ["failed", "done"]);
  assert.match(saved.items[0]?.error ?? "", /restarted/);
  assert.equal(typeof saved.items[0]?.durationMs, "number");
});
