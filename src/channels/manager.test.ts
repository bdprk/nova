import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ChannelManager } from "./manager.ts";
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
  const dataDir = await mkdtemp(join(tmpdir(), "aedot-owners-"));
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
  const dataDir = await mkdtemp(join(tmpdir(), "aedot-owners-"));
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
  const dataDir = await mkdtemp(join(tmpdir(), "aedot-owners-"));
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
  const dataDir = await mkdtemp(join(tmpdir(), "aedot-owners-"));
  const manager = new ChannelManager({ dataDir, host });
  await manager.start();

  await assert.rejects(
    manager.sendTest("telegram", { chatId: "123" }, "hello"),
    /Enable the channel before sending a test message/,
  );
  await manager.stop();
});
