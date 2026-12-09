import assert from "node:assert/strict";
import test from "node:test";
import { MAX_USAGE_ENTRIES, summarizeUsage, type UsageEntry } from "./ledger.ts";

function entry(overrides: Partial<UsageEntry> = {}): UsageEntry {
  return {
    id: `run-${Math.random()}`,
    runKey: "1:2",
    conversationId: "1",
    source: "chat",
    provider: "openai",
    modelId: "test-model",
    calls: 1,
    inputTokens: 100,
    outputTokens: 50,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 150,
    costUsd: 0.01,
    at: 1_000,
    ...overrides,
  };
}

test("an empty ledger summarizes to zeros, not undefined", () => {
  const summary = summarizeUsage([]);
  assert.deepEqual(summary.totals, { calls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0 });
  assert.deepEqual(summary.bySource, []);
  assert.deepEqual(summary.byModel, []);
  assert.deepEqual(summary.recent, []);
});

test("totals sum every counter across runs", () => {
  const summary = summarizeUsage([
    entry({ calls: 2, inputTokens: 10, outputTokens: 5, totalTokens: 15, costUsd: 0.5 }),
    entry({ calls: 1, inputTokens: 30, outputTokens: 20, totalTokens: 50, costUsd: 0.25 }),
  ]);
  assert.equal(summary.totals.calls, 3);
  assert.equal(summary.totals.inputTokens, 40);
  assert.equal(summary.totals.outputTokens, 25);
  assert.equal(summary.totals.totalTokens, 65);
  assert.equal(summary.totals.costUsd, 0.75);
});

test("cost is grouped by source and sorted most expensive first", () => {
  const summary = summarizeUsage([
    entry({ source: "chat", costUsd: 0.1 }),
    entry({ source: "routine", costUsd: 0.9 }),
    entry({ source: "routine", costUsd: 0.2 }),
    entry({ source: "channel", costUsd: 0.3 }),
  ]);
  assert.deepEqual(
    summary.bySource.map((row) => [row.source, row.calls, Math.round(row.costUsd * 100) / 100]),
    [
      ["routine", 2, 1.1],
      ["channel", 1, 0.3],
      ["chat", 1, 0.1],
    ],
  );
});

test("cost is grouped by provider and model, with distinct models kept apart", () => {
  const summary = summarizeUsage([
    entry({ provider: "openai", modelId: "gpt", costUsd: 1 }),
    entry({ provider: "openai", modelId: "gpt", costUsd: 0.5 }),
    entry({ provider: "anthropic", modelId: "claude", costUsd: 2 }),
    entry({ provider: "local", modelId: "gpt", costUsd: 0 }),
  ]);
  assert.equal(summary.byModel.length, 3);
  assert.equal(summary.byModel[0]?.provider, "anthropic");
  assert.equal(summary.byModel[0]?.costUsd, 2);
  const gpt = summary.byModel.find((row) => row.provider === "openai" && row.modelId === "gpt");
  assert.equal(gpt?.calls, 2);
  assert.equal(gpt?.costUsd, 1.5);
});

test("recent is newest first and capped by the caller's limit", () => {
  const summary = summarizeUsage(
    [
      entry({ id: "old", at: 100 }),
      entry({ id: "new", at: 300 }),
      entry({ id: "mid", at: 200 }),
    ],
    2,
  );
  assert.deepEqual(summary.recent.map((row) => row.id), ["new", "mid"]);
});

test("the ledger cap is a number a caller can rely on", () => {
  assert.ok(Number.isInteger(MAX_USAGE_ENTRIES));
  assert.ok(MAX_USAGE_ENTRIES > 0);
});

test("summarize does not mutate the caller's array", () => {
  const items = [entry({ id: "a", at: 1 }), entry({ id: "b", at: 2 })];
  summarizeUsage(items, 1);
  assert.deepEqual(items.map((row) => row.id), ["a", "b"]);
});