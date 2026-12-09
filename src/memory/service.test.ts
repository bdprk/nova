import assert from "node:assert/strict";
import { test } from "node:test";
import {
  applySupersede,
  clampConfidence,
  legacyFactToMemory,
  memoryStats,
  rankMemoryItems,
  rankMemoryItemsHybrid,
  searchTerms,
  scoreMemoryItem,
  shouldAutoAccept,
} from "./service.ts";
import type { MemoryItem } from "./types.ts";

function item(overrides: Partial<MemoryItem> = {}): MemoryItem {
  return {
    id: "memory-1",
    text: "prefers concise Chinese answers",
    kind: "preference",
    scope: "account",
    tags: [],
    source: "user",
    confidence: 1,
    createdAt: 0,
    updatedAt: 0,
    useCount: 0,
    revision: 1,
    ...overrides,
  };
}

test("search terms include ascii words and Chinese bigrams", () => {
  const terms = searchTerms("每周 复盘 Weekly Review");
  assert.ok(terms.includes("weekly"));
  assert.ok(terms.includes("review"));
  assert.ok(terms.includes("每周"));
  assert.ok(terms.includes("复盘"));
});

test("confidence is clamped to the documented range", () => {
  assert.equal(clampConfidence(undefined), 1);
  assert.equal(clampConfidence(-2), 0);
  assert.equal(clampConfidence(0.42), 0.42);
  assert.equal(clampConfidence(9), 1);
});

test("exact matches outrank unrelated memories", () => {
  const query = "weekly review";
  const terms = searchTerms(query);
  const relevant = scoreMemoryItem(item({ text: "weekly review every Friday" }), query, terms);
  const unrelated = scoreMemoryItem(item({ text: "dentist appointment" }), query, terms);
  assert.ok(relevant > 0);
  assert.equal(unrelated, 0);
});

test("expired memories are excluded unless requested", () => {
  const now = 1_000;
  const expired = item({ id: "expired", text: "old fact", validUntil: now - 1 });
  const active = item({ id: "active", text: "current fact" });
  const defaultResult = rankMemoryItems([expired, active], "", {}, now);
  assert.deepEqual(defaultResult.map((entry) => entry.id), ["active"]);
  const includeExpired = rankMemoryItems([expired, active], "", { includeExpired: true }, now);
  assert.equal(includeExpired.length, 2);
});

test("conversation-scoped memories do not leak into other conversations", () => {
  const scoped = item({
    id: "scoped",
    scope: "conversation",
    conversationId: "7",
    text: "deploy on Friday",
  });
  const options = { conversationId: "8" };
  assert.deepEqual(rankMemoryItems([scoped], "deploy", options), []);
  assert.equal(rankMemoryItems([scoped], "deploy", { conversationId: "7" }).length, 1);
});

test("legacy facts migrate into global structured facts", () => {
  const migrated = legacyFactToMemory({
    id: "legacy",
    text: "likes tea",
    tags: ["drink"],
    createdAt: 10,
    updatedAt: 20,
  });
  assert.equal(migrated.kind, "fact");
  assert.equal(migrated.scope, "account");
  assert.equal(migrated.confidence, 1);
  assert.equal(migrated.revision, 1);
  assert.deepEqual(migrated.tags, ["drink"]);
});

test("supersede expires the old memory but keeps it for audit", () => {
  const now = 1_000;
  const old = item({ id: "old", text: "uses VS Code", revision: 1 });
  const replacement = item({ id: "new", text: "uses Cursor" });
  const applied = applySupersede([old, replacement], "new", ["old"], now);
  assert.deepEqual(applied, ["old"]);
  assert.equal(old.validUntil, now);
  assert.equal(old.revision, 2);
  assert.equal(old.text, "uses VS Code");
  assert.deepEqual(rankMemoryItems([old, replacement], "", {}, now).map((entry) => entry.id), ["new"]);
});

test("supersede ignores unknown ids, self references, and already-expired items", () => {
  const now = 1_000;
  const expired = item({ id: "expired", validUntil: 500 });
  const applied = applySupersede([expired], "new", ["expired", "new", "missing"], now);
  assert.deepEqual(applied, []);
  assert.equal(expired.validUntil, 500);
});

test("memory stats count kinds and expired items", () => {
  const now = 1_000;
  const stats = memoryStats(
    [
      item({ id: "a", kind: "fact" }),
      item({ id: "b", kind: "fact", validUntil: 10 }),
      item({ id: "c", kind: "decision", supersedes: "a" }),
    ],
    now,
  );
  assert.equal(stats.total, 3);
  assert.equal(stats.expired, 1);
  assert.equal(stats.superseded, 1);
  assert.equal(stats.byKind.fact, 2);
  assert.equal(stats.byKind.decision, 1);
});

test("a vector hit rescues a keyword miss but never outranks a keyword hit", () => {
  const exact = item({ id: "exact", text: "production deploy target is a VPS", kind: "fact" });
  const fuzzy = item({ id: "fuzzy", text: "deployment notes from last year", kind: "fact" });
  // The fuzzy item is a near-perfect vector match; the exact item only matched
  // the query literally. Keyword ranking must still win.
  const similarities = new Map([
    ["exact", 0.4],
    ["fuzzy", 0.99],
  ]);
  const ranked = rankMemoryItemsHybrid([exact, fuzzy], "deploy", {}, similarities);
  assert.deepEqual(ranked.map((entry) => entry.id), ["exact", "fuzzy"]);

  // With no keyword hit at all, the vector still surfaces the right memory.
  const rescued = rankMemoryItemsHybrid([exact, fuzzy], "deploymnt", {}, similarities);
  assert.equal(rescued[0]?.id, "fuzzy");
});

test("a vector hit below the floor does not surface an unrelated memory", () => {
  const unrelated = item({ id: "unrelated", text: "dentist appointment", kind: "event" });
  const ranked = rankMemoryItemsHybrid([unrelated], "deploy", {}, new Map([["unrelated", 0.2]]));
  assert.deepEqual(ranked, []);
});

test("auto-accept fires at or above the threshold and never when it is disabled", () => {
  assert.equal(shouldAutoAccept(0.8, 0.8), true);
  assert.equal(shouldAutoAccept(0.79, 0.8), false);
  assert.equal(shouldAutoAccept(1, 0), false);
  assert.equal(shouldAutoAccept(1, 2), false);
});
