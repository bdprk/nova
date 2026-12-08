import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ShardScheduler } from "./scheduler.ts";
import type { NovaConfig } from "./config.ts";
import type { HostRegistry } from "./host-registry.ts";

const USER_ID = "0123456789abcdef0123456789abcdef";

function shard(dataDir: string, tasks: Array<Record<string, unknown>>): void {
  const dir = join(dataDir, "users", USER_ID);
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, "nova.sqlite"));
  db.exec(`CREATE TABLE tasks (id INTEGER PRIMARY KEY, status TEXT NOT NULL, record TEXT NOT NULL)`);
  const insert = db.prepare("INSERT INTO tasks (id, status, record) VALUES (?, ?, ?)");
  tasks.forEach((task, index) => {
    insert.run(index + 1, String(task.status), JSON.stringify(task));
  });
  db.close();
}

function task(status: string, state: Record<string, unknown>) {
  return { id: 1, conversationId: 1, kind: "nova.reminder", version: 1, state, status };
}

function harness() {
  const dataDir = mkdtempSync(join(tmpdir(), "nova-scheduler-"));
  const acquired: string[] = [];
  const closed: string[] = [];
  const registry = {
    acquire: async (id: string) => {
      acquired.push(id);
      return {} as never;
    },
    close: async (id: string) => {
      closed.push(id);
    },
  } as unknown as HostRegistry;
  const config = { dataDir } as NovaConfig;
  return { dataDir, registry, config, acquired, closed };
}

test("a due sleeping task wakes its shard", async () => {
  const h = harness();
  try {
    shard(h.dataDir, [task("sleeping", { status: "sleeping", checkpoint: {}, until: Date.now() - 1 })]);
    const scheduler = new ShardScheduler(h.config, h.registry, { intervalMs: 60_000 });
    await scheduler.tick();
    assert.deepEqual(h.acquired, [USER_ID]);
  } finally {
    rmSync(h.dataDir, { recursive: true, force: true });
  }
});

test("a sleeping task in the future does not wake its shard", async () => {
  const h = harness();
  try {
    shard(h.dataDir, [task("sleeping", { status: "sleeping", checkpoint: {}, until: Date.now() + 600_000 })]);
    const scheduler = new ShardScheduler(h.config, h.registry, { intervalMs: 60_000 });
    await scheduler.tick();
    assert.deepEqual(h.acquired, []);
  } finally {
    rmSync(h.dataDir, { recursive: true, force: true });
  }
});

test("a shard without a database is skipped", async () => {
  const h = harness();
  try {
    mkdirSync(join(h.dataDir, "users", USER_ID), { recursive: true });
    const scheduler = new ShardScheduler(h.config, h.registry, { intervalMs: 60_000 });
    await scheduler.tick();
    assert.deepEqual(h.acquired, []);
  } finally {
    rmSync(h.dataDir, { recursive: true, force: true });
  }
});

test("non-hex directories are ignored", async () => {
  const h = harness();
  try {
    shard(h.dataDir, [task("pending", { status: "pending" })]);
    mkdirSync(join(h.dataDir, "users", "not-an-account"), { recursive: true });
    const scheduler = new ShardScheduler(h.config, h.registry, { intervalMs: 60_000 });
    await scheduler.tick();
    assert.deepEqual(h.acquired, [USER_ID]);
  } finally {
    rmSync(h.dataDir, { recursive: true, force: true });
  }
});

test("stop prevents further passes", async () => {
  const h = harness();
  try {
    shard(h.dataDir, [task("pending", { status: "pending" })]);
    const scheduler = new ShardScheduler(h.config, h.registry, { intervalMs: 60_000 });
    await scheduler.stop();
    await scheduler.tick();
    assert.deepEqual(h.acquired, []);
  } finally {
    rmSync(h.dataDir, { recursive: true, force: true });
  }
});
