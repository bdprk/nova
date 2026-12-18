import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { cosineSimilarity, createHashEmbeddingProvider } from "./embeddings.ts";
import { rankMemoryItemsHybrid } from "./service.ts";
import { MemoryVectorIndex } from "./vector-index.ts";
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

function tempPath(): { path: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "nova-vec-"));
  return {
    path: join(dir, "vectors.sqlite"),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

test("hash embeddings are deterministic and unit length", async () => {
  const provider = createHashEmbeddingProvider(128);
  const [first] = (await provider.embed(["weekly review on Friday"])) ?? [];
  const [second] = (await provider.embed(["weekly review on Friday"])) ?? [];
  assert.ok(first && second);
  assert.deepEqual(first, second);
  let norm = 0;
  for (const value of first) norm += value * value;
  assert.ok(Math.abs(Math.sqrt(norm) - 1) < 1e-6);
});

test("cosine similarity is 1 for identical text and low for unrelated text", async () => {
  const provider = createHashEmbeddingProvider();
  const [a, b, c] = (await provider.embed([
    "deploy the release on Friday",
    "deploy the release on Friday",
    "buy milk and eggs",
  ])) ?? [];
  assert.ok(a && b && c);
  assert.ok(cosineSimilarity(a, b) > 0.999);
  assert.ok(cosineSimilarity(a, c) < 0.2);
});

test("index persists vectors and rebuilds after reopen", async () => {
  const { path, cleanup } = tempPath();
  try {
    const provider = createHashEmbeddingProvider();
    const items = [item({ id: "a", text: "the user ships on Fridays" }), item({ id: "b", text: "the user drinks tea" })];

    const first = new MemoryVectorIndex(path, provider);
    first.open();
    await first.sync(items);
    assert.equal(first.status().indexed, 2);
    first.close();

    const second = new MemoryVectorIndex(path, provider);
    second.open();
    assert.equal(second.status().indexed, 2);
    const similarities = await second.similarities("Friday ship", items);
    assert.ok((similarities.get("a") ?? 0) > (similarities.get("b") ?? 0));
    second.close();
  } finally {
    cleanup();
  }
});

test("sync drops vectors for deleted memories", async () => {
  const { path, cleanup } = tempPath();
  try {
    const index = new MemoryVectorIndex(path, createHashEmbeddingProvider());
    index.open();
    await index.sync([item({ id: "a" }), item({ id: "b", text: "other" })]);
    await index.sync([item({ id: "a" })]);
    assert.equal(index.status().indexed, 1);
    index.close();

    const reopened = new MemoryVectorIndex(path, createHashEmbeddingProvider());
    reopened.open();
    assert.equal(reopened.status().indexed, 1);
    reopened.close();
  } finally {
    cleanup();
  }
});

test("hybrid ranking lets a paraphrase surface without a keyword hit", () => {
  const paraphrase = item({ id: "paraphrase", text: "works best in the morning", updatedAt: 0 });
  const unrelated = item({ id: "unrelated", text: "dentist appointment", updatedAt: 0 });
  const similarities = new Map([
    ["paraphrase", 0.82],
    ["unrelated", 0.02],
  ]);
  const ranked = rankMemoryItemsHybrid([paraphrase, unrelated], "early hours", {}, similarities, 0);
  assert.deepEqual(ranked.map((entry) => entry.id), ["paraphrase"]);
});

test("weak vector similarity alone does not surface unrelated memories", () => {
  const weak = item({ id: "weak", text: "dentist appointment" });
  const ranked = rankMemoryItemsHybrid([weak], "quarterly planning", {}, new Map([["weak", 0.2]]), 0);
  assert.deepEqual(ranked, []);
});

test("keyword hits still win when vectors are absent", () => {
  const match = item({ id: "match", text: "weekly review every Friday" });
  const other = item({ id: "other", text: "dentist appointment" });
  const ranked = rankMemoryItemsHybrid([match, other], "weekly review", {}, new Map());
  assert.deepEqual(ranked.map((entry) => entry.id), ["match"]);
});
