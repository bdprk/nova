import assert from "node:assert/strict";
import { test } from "node:test";
import type { EntryRecord } from "@earendil-works/pi-durable";
import { entryText, makeExcerpt, queryTerms, rankTranscriptHits } from "./transcript.ts";

function entry(value: Record<string, unknown>): EntryRecord {
  return { conversationId: 1, ...value } as unknown as EntryRecord;
}

function user(id: number, content: unknown): EntryRecord {
  return entry({ id, kind: "pi.user", model: [{ role: "user", content, timestamp: id }] });
}

function assistant(id: number, content: unknown): EntryRecord {
  return entry({ id, kind: "pi.assistant", model: [{ role: "assistant", content, timestamp: id }] });
}

test("entryText reads plain and block-shaped messages", () => {
  assert.deepEqual(entryText(user(1, "hello there")), { kind: "user", text: "hello there" });
  assert.deepEqual(
    entryText(assistant(2, [{ type: "thinking", thinking: "hmm" }, { type: "text", text: "answer" }])),
    { kind: "assistant", text: "answer" },
  );
});

test("entryText ignores system, tool and empty entries", () => {
  assert.equal(entryText(entry({ id: 1, kind: "pi.system", model: [{ role: "system", content: "prompt" }] })), undefined);
  assert.equal(entryText(entry({ id: 2, kind: "pi.tool-result", data: { ok: true } })), undefined);
  assert.equal(entryText(user(3, "   ")), undefined);
  assert.equal(entryText(user(4, [] as unknown[])), undefined);
  assert.equal(entryText(entry({ id: 5, kind: "pi.user" })), undefined);
});

test("excerpt keeps the match and marks both cuts", () => {
  const text = `${"a".repeat(120)} needle ${"b".repeat(120)}`;
  const excerpt = makeExcerpt(text, "needle", 20);
  assert.ok(excerpt.includes("needle"));
  assert.ok(excerpt.startsWith("…"));
  assert.ok(excerpt.endsWith("…"));
  assert.ok(excerpt.length < text.length);
});

test("excerpt without a match falls back to the head", () => {
  const excerpt = makeExcerpt("short text", "absent", 20);
  assert.equal(excerpt, "short text");
});

test("search is case-insensitive and keeps entry ids", () => {
  const hits = rankTranscriptHits([user(7, "Deploy to the VPS tonight"), user(8, "unrelated")], "conv-a", "vps", 10);
  assert.equal(hits.length, 1);
  assert.equal(hits[0]?.entryId, 7);
  assert.equal(hits[0]?.conversationId, "conv-a");
  assert.equal(hits[0]?.kind, "user");
});

test("assistant replies are searchable too", () => {
  const hits = rankTranscriptHits(
    [assistant(2, [{ type: "text", text: "The conclusion is to ship on Friday." }])],
    "conv-b",
    "conclusion",
    10,
  );
  assert.equal(hits.length, 1);
  assert.equal(hits[0]?.kind, "assistant");
});

test("empty query matches nothing and limit truncates", () => {
  const entries = [user(1, "same phrase"), user(2, "same phrase"), user(3, "same phrase")];
  assert.deepEqual(rankTranscriptHits(entries, "c", "   ", 10), []);
  assert.equal(rankTranscriptHits(entries, "c", "same", 2).length, 2);
});

test("queryTerms splits words, dedupes, and keeps quoted phrases", () => {
  assert.deepEqual(queryTerms("Deploy  to the vps deploy"), ["deploy", "to", "the", "vps"]);
  assert.deepEqual(queryTerms('"deploy to" vps'), ["deploy to", "vps"]);
  assert.deepEqual(queryTerms("   "), []);
});

test("multiple terms must all appear, in any order", () => {
  const entries = [user(1, "Deploy the app to the VPS"), user(2, "Deploy only"), user(3, "VPS only")];
  const hits = rankTranscriptHits(entries, "c", "vps deploy", 10);
  assert.deepEqual(hits.map((hit) => hit.entryId), [1]);
});

test("a quoted phrase is matched literally", () => {
  const entries = [user(1, "we should deploy to the vps"), user(2, "deploy the vps")];
  assert.deepEqual(rankTranscriptHits(entries, "c", '"deploy to"', 10).map((hit) => hit.entryId), [1]);
});

test("the excerpt centers on the earliest term", () => {
  const text = `${"a".repeat(100)} first ${"b".repeat(100)} second ${"c".repeat(100)}`;
  const excerpt = makeExcerpt(text, "second first", 15);
  assert.ok(excerpt.includes("first"));
  assert.ok(!excerpt.includes("second"));
});
