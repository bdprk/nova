import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { EventLog } from "./event-log.ts";

test("events are appended as one JSON object per line", async () => {
  const dir = await mkdtemp(join(tmpdir(), "nova-log-"));
  const log = new EventLog({ dir });
  log.log("turn.start", { conversation: "c1" });
  log.log("turn.end", { ok: true });

  const recent = await log.readRecent();
  assert.deepEqual(
    recent.map((record) => record.event),
    ["turn.end", "turn.start"],
  );
});

test("a file rotates once it would exceed the byte cap", async () => {
  const dir = await mkdtemp(join(tmpdir(), "nova-log-"));
  const log = new EventLog({ dir, maxFileBytes: 300 });
  for (let index = 0; index < 40; index += 1) {
    log.log("tick", { index, padding: "x".repeat(20) });
  }

  const names = (await readdir(dir)).filter((name) => name.endsWith(".jsonl"));
  assert.ok(names.length > 1, `expected a rotated file, got ${names.join(", ")}`);
  for (const name of names) {
    const size = Buffer.byteLength(await readFile(join(dir, name), "utf8"), "utf8");
    assert.ok(size <= 300 + 120, `${name} is ${size} bytes`);
  }
});

test("older files are pruned to the configured count", async () => {
  const dir = await mkdtemp(join(tmpdir(), "nova-log-"));
  const log = new EventLog({ dir, maxFileBytes: 200, maxFiles: 3 });
  for (let index = 0; index < 200; index += 1) {
    log.log("tick", { index, padding: "y".repeat(20) });
  }
  const names = (await readdir(dir)).filter((name) => name.endsWith(".jsonl"));
  assert.ok(names.length <= 3, `kept ${names.length} files: ${names.join(", ")}`);
});

test("a corrupted line is skipped instead of failing the read", async () => {
  const dir = await mkdtemp(join(tmpdir(), "nova-log-"));
  const log = new EventLog({ dir });
  log.log("good.one", {});
  await writeFile(log.path, `${await readFile(log.path, "utf8")}{not json}\n`, "utf8");
  log.log("good.two", {});

  const recent = await log.readRecent();
  assert.deepEqual(
    recent.map((record) => record.event),
    ["good.two", "good.one"],
  );
});

test("fields that cannot be serialized do not lose the event", async () => {
  const dir = await mkdtemp(join(tmpdir(), "nova-log-"));
  const log = new EventLog({ dir });
  const circular: Record<string, unknown> = {};
  circular.self = circular;
  log.log("circular", circular);

  const recent = await log.readRecent();
  assert.equal(recent[0]?.event, "circular");
  assert.match(JSON.stringify(recent[0]), /could not be serialized/);
});
