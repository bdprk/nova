import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TextOutboxStore } from "./text-outbox.ts";

test("TextOutboxStore persists across reloads, backs off on failure, and marks dead after max retries", () => {
  const dir = mkdtempSync(join(tmpdir(), "nova-outbox-"));
  const file = join(dir, "channels-outbox.json");
  try {
    const store = new TextOutboxStore(file);
    const entry = store.enqueue("telegram", { chatId: "123" }, "hello world", 10_000);
    assert.equal(store.due("telegram", 10_000).length, 1);

    // Reload from disk to verify durability.
    const reloaded = new TextOutboxStore(file);
    assert.equal(reloaded.list().length, 1);

    // Fail once -> backoff 2s.
    reloaded.markFailed(entry.id, "network timeout", 10_000);
    assert.equal(reloaded.due("telegram", 11_000).length, 0);
    assert.equal(reloaded.due("telegram", 12_000).length, 1);

    // Exhaust remaining retries -> marked dead and no longer due.
    for (let i = 0; i < 4; i += 1) {
      reloaded.markFailed(entry.id, "still down", 20_000 + i * 1000);
    }
    assert.equal(reloaded.due("telegram", 999_999).length, 0);
    assert.equal(reloaded.list()[0]?.dead, true);

    // Successful send removes entry.
    const second = reloaded.enqueue("telegram", { chatId: "123" }, "ok", 30_000);
    reloaded.markSent(second.id);
    assert.equal(reloaded.list().some((item) => item.id === second.id), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
