import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SpillStore } from "./spill.ts";
import { limitResultContent } from "../extensions/guard.ts";
import { boundPromptText, MAX_PROFILE_BLOCK_CHARS } from "../extensions/persona.ts";
import { computeApprovalActionId } from "../extensions/approval.ts";

test("SpillStore writes, paginates, and rejects invalid ids", () => {
  const dir = mkdtempSync(join(tmpdir(), "nova-spill-"));
  try {
    const store = new SpillStore(dir);
    const payload = "A".repeat(100) + "B".repeat(100);
    const record = store.put("run_command", payload);
    assert.match(record.id, /^sp_[0-9a-f]{12}$/);
    assert.equal(record.totalChars, 200);

    const first = store.read(record.id, 0, 100);
    assert.ok(first);
    assert.equal(first.text, "A".repeat(100));
    assert.equal(first.hasMore, true);
    assert.equal(first.nextOffset, 100);

    const second = store.read(record.id, first.nextOffset, 100);
    assert.ok(second);
    assert.equal(second.text, "B".repeat(100));
    assert.equal(second.hasMore, false);

    assert.equal(store.read("../secret", 0, 100), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("limitResultContent spills oversized tool output and references read_object", () => {
  const dir = mkdtempSync(join(tmpdir(), "nova-spill-guard-"));
  try {
    const store = new SpillStore(dir);
    const large = "X".repeat(500);
    const limited = limitResultContent(
      { output: [{ type: "text", text: large }] },
      100,
      store,
      "mcp_call",
    );
    const firstPart = limited.output?.[0];
    assert.ok(firstPart && "text" in firstPart);
    const match = firstPart.text.match(/sp_[0-9a-f]{12}/);
    assert.ok(match, "truncation notice should contain spill id");
    const restored = store.read(match[0], 0, 600);
    assert.equal(restored?.text, large);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("boundPromptText caps oversized persona blocks", () => {
  const over = "p".repeat(MAX_PROFILE_BLOCK_CHARS + 50);
  const bounded = boundPromptText(over, MAX_PROFILE_BLOCK_CHARS);
  assert.ok(bounded.includes(`truncated at ${MAX_PROFILE_BLOCK_CHARS} characters`));
  assert.ok(bounded.startsWith("p".repeat(MAX_PROFILE_BLOCK_CHARS)));
});

test("computeApprovalActionId is canonical across key order and sensitive to changes", () => {
  const a = computeApprovalActionId("write_file", "Write a.txt", { b: 2, a: 1 });
  const b = computeApprovalActionId("write_file", "Write a.txt", { a: 1, b: 2 });
  const c = computeApprovalActionId("write_file", "Write a.txt", { a: 1, b: 3 });
  assert.match(a, /^act_[0-9a-f]{12}$/);
  assert.equal(a, b);
  assert.notEqual(a, c);
});
