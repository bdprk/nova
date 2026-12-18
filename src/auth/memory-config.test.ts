import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { NovaConfig } from "../config.ts";
import { AuthStore } from "./store.ts";
import {
  effectiveMemoryConfig,
  publicMemoryConfig,
  readMemoryConfig,
  writeMemoryConfig,
} from "./memory-config.ts";

function baseConfig(): NovaConfig {
  return {
    memoryVectors: "lexical",
    memoryRanking: "tiered",
    memoryRerank: "off",
    embeddingDim: 256,
    rerankTimeoutMs: 8_000,
    rerankCandidates: 30,
  } as unknown as NovaConfig;
}

function withStore(run: (store: AuthStore) => void): void {
  const directory = mkdtempSync(join(tmpdir(), "nova-memory-config-"));
  const store = AuthStore.open(directory);
  try {
    run(store);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

test("memory settings round-trip and hide API keys in the public shape", () => {
  withStore((store) => {
    const current = effectiveMemoryConfig(baseConfig());
    const saved = writeMemoryConfig(store, {
      vectors: "remote",
      ranking: "rrf",
      rerank: "remote",
      embeddingBaseUrl: "https://api.example.com/v1",
      embeddingModel: "embed-test",
      embeddingDim: 64,
      embeddingApiKey: "embed-secret",
      rerankBaseUrl: "https://api.example.com/v1",
      rerankModel: "rerank-test",
      rerankCandidates: 20,
      rerankApiKey: "rerank-secret",
    }, current);
    assert.equal(saved.vectors, "remote");
    assert.equal(saved.ranking, "rrf");
    assert.equal(saved.rerank, "remote");

    const read = readMemoryConfig(store);
    assert.equal(read?.embeddingApiKey, "embed-secret");
    assert.equal(read?.rerankApiKey, "rerank-secret");
    const published = publicMemoryConfig(read!);
    assert.equal(published.hasEmbeddingApiKey, true);
    assert.equal(published.hasRerankApiKey, true);
    assert.equal("embeddingApiKey" in published, false);
    assert.equal("rerankApiKey" in published, false);
  });
});

test("an unchanged secret is kept when the form leaves it blank", () => {
  withStore((store) => {
    const current = effectiveMemoryConfig(baseConfig());
    const saved = writeMemoryConfig(store, { embeddingApiKey: "first" }, current);
    const next = writeMemoryConfig(store, { embeddingApiKey: "" }, saved);
    assert.equal(next.embeddingApiKey, "first");
    assert.equal(readMemoryConfig(store)?.embeddingApiKey, "first");
  });
});

test("invalid mode and numeric fields are rejected", () => {
  withStore((store) => {
    const current = effectiveMemoryConfig(baseConfig());
    assert.throws(() => writeMemoryConfig(store, { vectors: "bogus" }, current), /vectors must be off/);
    assert.throws(() => writeMemoryConfig(store, { embeddingDim: 10 }, current), /embeddingDim must be an integer/);
    assert.throws(() => writeMemoryConfig(store, { rerankCandidates: 2 }, current), /rerankCandidates must be an integer/);
    assert.throws(() => writeMemoryConfig(store, { embeddingBaseUrl: "file:///tmp/x" }, current), /absolute http/);
  });
});