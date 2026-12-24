import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ChannelManager, speakerLine } from "./manager.ts";
import type { ChannelHostBridge, ChannelId } from "./types.ts";

const host: ChannelHostBridge = {
  async ensureConversation(channelId) {
    return `conversation-${channelId}`;
  },
  async ask() {
    return { status: "unanswered" };
  },
};

type OwnerAccess = {
  resolveOwner(id: ChannelId, senderId: string): Promise<string>;
};

function owners(manager: ChannelManager): OwnerAccess {
  return manager as unknown as OwnerAccess;
}

async function readOwners(dataDir: string): Promise<Record<string, string>> {
  const value = JSON.parse(await readFile(join(dataDir, "channels", "channels.json"), "utf8")) as {
    owners?: Record<string, string>;
  };
  return value.owners ?? {};
}

test("first senders are bound independently per channel", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "nova-owners-"));
  const manager = new ChannelManager({ dataDir, host });
  await manager.start();

  assert.equal(await owners(manager).resolveOwner("telegram", "telegram-a"), "telegram-a");
  assert.equal(await owners(manager).resolveOwner("feishu", "feishu-b"), "feishu-b");
  assert.equal(await owners(manager).resolveOwner("telegram", "telegram-c"), "telegram-a");
  assert.equal(await owners(manager).resolveOwner("feishu", "feishu-c"), "feishu-b");

  assert.deepEqual(await readOwners(dataDir), {
    telegram: "telegram-a",
    feishu: "feishu-b",
  });
  await manager.stop();
});

test("a configured owner wins and clearing it unbinds the channel", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "nova-owners-"));
  const manager = new ChannelManager({ dataDir, host });
  await manager.start();
  assert.equal(await owners(manager).resolveOwner("telegram", "first-sender"), "first-sender");
  await manager.updateChannel("telegram", { ownerId: "configured-owner" });

  assert.equal(await owners(manager).resolveOwner("telegram", "second-sender"), "configured-owner");

  await manager.updateChannel("telegram", { ownerId: "" });
  assert.equal(await owners(manager).resolveOwner("telegram", "new-first-sender"), "new-first-sender");
  assert.deepEqual(await readOwners(dataDir), { telegram: "new-first-sender" });
  await manager.stop();
});

test("the legacy global owner does not apply to any channel", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "nova-owners-"));
  await mkdir(join(dataDir, "channels"), { recursive: true });
  await writeFile(
    join(dataDir, "channels", "channels.json"),
    JSON.stringify({ version: 1, ownerId: "legacy-owner", channels: {} }),
    "utf8",
  );
  const manager = new ChannelManager({ dataDir, host });
  await manager.start();

  assert.equal(await owners(manager).resolveOwner("telegram", "telegram-first"), "telegram-first");
  assert.equal(await owners(manager).resolveOwner("feishu", "feishu-first"), "feishu-first");
  assert.deepEqual(await readOwners(dataDir), {
    telegram: "telegram-first",
    feishu: "feishu-first",
  });
  await manager.stop();
});

test("test send refuses a disabled channel before touching the adapter", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "nova-owners-"));
  const manager = new ChannelManager({ dataDir, host });
  await manager.start();

  await assert.rejects(
    manager.sendTest("telegram", { chatId: "123" }, "hello"),
    /Enable the channel before sending a test message/,
  );
  await manager.stop();
});

test("an inbound file is saved in the workspace and named in the prompt", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "nova-owners-"));
  const workspaceDir = join(dataDir, "workspace");
  let asked: string | undefined;
  const recording: ChannelHostBridge = {
    async ensureConversation(channelId) {
      return `conversation-${channelId}`;
    },
    async ask(_conversationId, text) {
      asked = text;
      return { status: "done", answer: "ok" };
    },
  };
  const manager = new ChannelManager({ dataDir, workspaceDir, host: recording });
  await manager.start();
  const sent: string[] = [];
  (manager as unknown as { adapters: Map<string, unknown> }).adapters.set("telegram", {
    id: "telegram",
    label: "Telegram",
    async start() {},
    async stop() {},
    async sendText(_target: unknown, text: string) {
      sent.push(text);
    },
    onMessage() {},
    status() {
      return { status: "connected" };
    },
  });

  await (manager as unknown as {
    processInbound(id: ChannelId, message: unknown): Promise<void>;
  }).processInbound("telegram", {
    channel: "telegram",
    messageId: "77",
    chatId: "chat-1",
    chatType: "direct",
    senderId: "sender-1",
    text: "summarize this",
    timestamp: Date.now(),
    attachments: [{ name: "notes.txt", mimeType: "text/plain", data: new TextEncoder().encode("hello") }],
  });

  assert.match(asked ?? "", /summarize this/);
  assert.match(asked ?? "", /inbox\/telegram\/77\/notes\.txt/);
  assert.deepEqual(sent, ["ok"]);
  assert.equal(await readFile(join(workspaceDir, "inbox", "telegram", "77", "notes.txt"), "utf8"), "hello");
  await manager.stop();
});

test("an inbound message applies the channel's chosen agent before asking", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "nova-owners-"));
  const applied: Array<{ conversationId: string; agent: unknown }> = [];
  let asked: string | undefined;
  const routed: ChannelHostBridge = {
    async ensureConversation(channelId) {
      return `conversation-${channelId}`;
    },
    async ask(_conversationId, text) {
      asked = text;
      return { status: "done", answer: "ok" };
    },
    async resolveAgent(agentId) {
      return agentId === "bot:b1" ? { kind: "bot", id: "b1", name: "Sable" } : undefined;
    },
    async bindAgent(conversationId, agent) {
      applied.push({ conversationId, agent });
    },
  };
  const manager = new ChannelManager({ dataDir, host: routed });
  await manager.start();
  await manager.updateChannel("telegram", { agentId: "bot:b1" });
  (manager as unknown as { adapters: Map<string, unknown> }).adapters.set("telegram", {
    id: "telegram",
    label: "Telegram",
    async start() {},
    async stop() {},
    async sendText() {},
    onMessage() {},
    status() {
      return { status: "connected" };
    },
  });
  await (manager as unknown as {
    processInbound(id: ChannelId, message: unknown): Promise<void>;
  }).processInbound("telegram", {
    channel: "telegram",
    messageId: "78",
    chatId: "chat-1",
    chatType: "direct",
    senderId: "sender-1",
    text: "hello",
    timestamp: Date.now(),
  });

  assert.deepEqual(applied, [{ conversationId: "conversation-telegram", agent: { kind: "bot", id: "b1", name: "Sable" } }]);
  assert.equal(asked, "hello");
  await manager.stop();
});

test("a stale channel agent is skipped instead of blocking the reply", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "nova-owners-"));
  let bound = false;
  const routed: ChannelHostBridge = {
    async ensureConversation(channelId) {
      return `conversation-${channelId}`;
    },
    async ask() {
      return { status: "done", answer: "ok" };
    },
    async resolveAgent() {
      return undefined;
    },
    async bindAgent() {
      bound = true;
    },
  };
  const manager = new ChannelManager({ dataDir, host: routed });
  await manager.start();
  await manager.updateChannel("telegram", { agentId: "bot:deleted" });
  (manager as unknown as { adapters: Map<string, unknown> }).adapters.set("telegram", {
    id: "telegram",
    label: "Telegram",
    async start() {},
    async stop() {},
    async sendText() {},
    onMessage() {},
    status() {
      return { status: "connected" };
    },
  });
  await (manager as unknown as {
    processInbound(id: ChannelId, message: unknown): Promise<void>;
  }).processInbound("telegram", {
    channel: "telegram",
    messageId: "79",
    chatId: "chat-1",
    chatType: "direct",
    senderId: "sender-1",
    text: "hello",
    timestamp: Date.now(),
  });

  assert.equal(bound, false);
  await manager.stop();
});

test("a group reply names its speaker with one prefix", () => {
  assert.equal(speakerLine("hi", "Atlas"), "【Atlas】hi");
  assert.equal(speakerLine("hi"), "hi");
  assert.equal(speakerLine("hi", "  "), "hi");
});

test("the scheduled flush replays a queued reply without a new inbound message", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "nova-outbox-"));
  const manager = new ChannelManager({ dataDir, host });
  await manager.start();

  const sent: string[] = [];
  (manager as unknown as { adapters: Map<string, unknown> }).adapters.set("telegram", {
    id: "telegram",
    label: "Telegram",
    async start() {},
    async stop() {},
    async sendText(_target: unknown, text: string) {
      sent.push(text);
    },
    onMessage() {},
    status() {
      return { status: "connected" };
    },
  });
  const store = (manager as unknown as {
    textOutbox: {
      enqueue(id: ChannelId, target: { chatId: string }, text: string, now?: number): void;
      due(id: ChannelId): unknown[];
    };
  }).textOutbox;
  store.enqueue("telegram", { chatId: "chat-1" }, "queued reply", 0);

  await (manager as unknown as { flushDueOutbox(): Promise<void> }).flushDueOutbox();

  assert.deepEqual(sent, ["queued reply"]);
  assert.equal(store.due("telegram").length, 0);
  await manager.stop();
});

test("start schedules the outbox flush timer and stop clears it", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "nova-outbox-"));
  const manager = new ChannelManager({ dataDir, host });

  await manager.start();
  assert.ok((manager as unknown as { outboxTimer?: unknown }).outboxTimer);

  await manager.stop();
  assert.equal((manager as unknown as { outboxTimer?: unknown }).outboxTimer, undefined);
});
