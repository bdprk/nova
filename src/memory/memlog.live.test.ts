import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { MemlogBackend } from "./memlog.ts";

/**
 * Live contract test against a real memlog binary. Skipped unless
 * NOVA_MEMLOG_BIN points at one, so the default suite stays hermetic:
 *
 *   NOVA_MEMLOG_BIN=/path/to/memlog npm test
 *
 * It guards the one thing unit tests cannot: that the argv contract
 * (flags, stdout shapes, exit codes) still matches the shipped CLI.
 */
const binary = process.env.NOVA_MEMLOG_BIN;

test("live memlog binary honours the record/search/retract/sleep contract", { skip: binary === undefined }, async () => {
  assert.ok(binary !== undefined, "skip condition guarantees this");
  const directory = mkdtempSync(join(tmpdir(), "nova-memlog-live-"));
  const backend = new MemlogBackend({ backend: "memlog", binary, dataDir: directory });
  try {
    const eventId = await backend.record({
      text: "deploy target is a VPS",
      role: "decision",
      weight: 1.5,
      sessionId: "nova-account",
    });
    assert.ok(eventId !== undefined && /^evt_/.test(eventId), "record must return an evt_ id");

    const hits = await backend.search("deploy target", 5);
    assert.equal(hits[0]?.eventId, eventId, "best hit must be the recorded event");
    assert.ok((hits[0]?.timestampMs ?? 0) > 1_700_000_000_000, "timestamp must be in ms");

    assert.equal(await backend.retract(eventId), true);
    const after = await backend.search("deploy target", 10);
    assert.equal(after.some((hit) => hit.eventId === eventId), false, "retracted event must leave recall");

    assert.equal(await backend.sleepAuto(), true);
    assert.equal((await backend.health())?.healthy, true);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});