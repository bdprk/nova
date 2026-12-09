import assert from "node:assert/strict";
import { test } from "node:test";
import { exportMemory, parseMemoryExport, MEMORY_EXPORT_VERSION } from "./portable.ts";
import type { MemoryItem } from "./types.ts";

function item(overrides: Partial<MemoryItem> = {}): MemoryItem {
  return {
    id: "memory-1",
    text: "prefers concise answers",
    kind: "preference",
    scope: "account",
    tags: ["style"],
    source: "user",
    confidence: 0.9,
    createdAt: 1,
    updatedAt: 2,
    useCount: 3,
    revision: 2,
    ...overrides,
  };
}

test("export wraps items with a version and a count", () => {
  const exported = exportMemory([item()], new Date("2026-12-08T00:00:00.000Z"));
  assert.equal(exported.version, MEMORY_EXPORT_VERSION);
  assert.equal(exported.count, 1);
  assert.equal(exported.exportedAt, "2026-12-08T00:00:00.000Z");
  assert.equal(exported.items[0]?.text, "prefers concise answers");
});

test("a round-trip keeps the content that matters", () => {
  const exported = exportMemory([item({ validUntil: 99, supersedes: "old" })]);
  const { entries, errors } = parseMemoryExport(JSON.parse(JSON.stringify(exported)));
  assert.deepEqual(errors, []);
  assert.equal(entries.length, 1);
  assert.deepEqual(entries[0], {
    text: "prefers concise answers",
    kind: "preference",
    scope: "account",
    tags: ["style"],
    confidence: 0.9,
    source: "user",
  });
});

test("a bare array is accepted for hand-written files", () => {
  const { entries, errors } = parseMemoryExport([{ text: "deploys on Fridays", kind: "fact" }]);
  assert.deepEqual(errors, []);
  assert.equal(entries[0]?.source, "import");
  assert.equal(entries[0]?.confidence, 1);
});

test("unknown kinds and scopes fall back instead of failing the import", () => {
  const { entries } = parseMemoryExport([{ text: "x", kind: "gossip", scope: "team" }]);
  assert.equal(entries[0]?.kind, "fact");
  assert.equal(entries[0]?.scope, "account");
});

test("entries without text are reported and dropped", () => {
  const { entries, errors } = parseMemoryExport([{ text: "   " }, { kind: "fact" }, { text: "ok" }]);
  assert.equal(entries.length, 1);
  assert.deepEqual(errors, ["Item 1 has no text.", "Item 2 has no text."]);
});

test("text is normalised and tags are bounded and deduplicated", () => {
  const tags = ["a", "a", "b", ...Array.from({ length: 20 }, (_, index) => `t${index}`)];
  const { entries } = parseMemoryExport([{ text: "  lots   of\nspace  ", tags }]);
  assert.equal(entries[0]?.text, "lots of space");
  assert.equal(entries[0]?.tags.length, 12);
  assert.deepEqual(entries[0]?.tags.slice(0, 2), ["a", "b"]);
});

test("a newer export version is refused rather than half-read", () => {
  const { entries, errors } = parseMemoryExport({ version: 99, items: [{ text: "x" }] });
  assert.deepEqual(entries, []);
  assert.match(errors[0] ?? "", /newer than this build/);
});

test("a malformed payload explains what was expected", () => {
  assert.match(parseMemoryExport("nope").errors[0] ?? "", /items/);
  assert.match(parseMemoryExport({ items: {} }).errors[0] ?? "", /items/);
});

test("the import cap is enforced", () => {
  const many = Array.from({ length: 5_001 }, () => ({ text: "x" }));
  assert.match(parseMemoryExport(many).errors[0] ?? "", /5,000/);
});
