import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createMemorySearch, MAX_QUERY_CHARS } from "./search.ts";
import type { MemoryItem } from "./types.ts";

function item(id: string, text: string): MemoryItem {
  return {
    id,
    text,
    kind: "fact",
    scope: "account",
    tags: [],
    source: "user",
    confidence: 1,
    createdAt: 0,
    updatedAt: 0,
    useCount: 0,
    revision: 1,
  };
}

test("keyword-only mode leaves the vector index disabled", async () => {
  const directory = mkdtempSync(join(tmpdir(), "nova-memory-off-"));
  const search = createMemorySearch({
    mode: "off",
    indexPath: join(directory, "vectors.sqlite"),
    embeddingDim: 256,
  });
  try {
    assert.equal(search.status.enabled, false);
    assert.equal(search.status.ranking, "tiered");
    const result = await search.search([item("a", "deploy target is a VPS")], "deploy", { limit: 2 });
    assert.equal(result.mode, "keyword");
  } finally {
    search.index?.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("incomplete remote embedding config falls back to lexical vectors", async () => {
  const directory = mkdtempSync(join(tmpdir(), "nova-memory-remote-fallback-"));
  const search = createMemorySearch({
    mode: "remote",
    indexPath: join(directory, "vectors.sqlite"),
    embeddingDim: 8,
  });
  try {
    assert.equal(search.status.enabled, true);
    assert.equal(search.status.kind, "lexical");
    assert.match(search.status.provider, /^hash-/);
  } finally {
    search.index?.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("remote embedding mode uses the configured endpoint", async () => {
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const payload = JSON.parse(body) as { input?: string[] };
      const rows = (payload.input ?? []).map((text) => ({
        embedding: text.includes("deploy") ? [1, 0, 0, 0] : [0, 1, 0, 0],
      }));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: rows }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no server address");
  const directory = mkdtempSync(join(tmpdir(), "nova-memory-remote-"));
  const search = createMemorySearch({
    mode: "remote",
    indexPath: join(directory, "vectors.sqlite"),
    embeddingBaseUrl: `http://127.0.0.1:${address.port}/v1`,
    embeddingApiKey: "test",
    embeddingModel: "embed-test",
    embeddingDim: 4,
  });
  try {
    assert.equal(search.status.kind, "semantic");
    assert.equal(search.status.provider, "remote-embed-test");
    const result = await search.search(
      [item("deploy", "deploy target is a VPS"), item("tea", "the user drinks tea")],
      "deploy",
      { limit: 2 },
    );
    assert.equal(result.mode, "hybrid");
    assert.equal(result.items[0]?.id, "deploy");
  } finally {
    search.index?.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(directory, { recursive: true, force: true });
  }
});

test("remote embedding failure degrades that query to keyword ranking", async () => {
  const server = createServer((_req, res) => {
    res.writeHead(500, { "content-type": "application/json" });
    res.end("{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no server address");
  const directory = mkdtempSync(join(tmpdir(), "nova-memory-remote-fail-"));
  const search = createMemorySearch({
    mode: "remote",
    indexPath: join(directory, "vectors.sqlite"),
    embeddingBaseUrl: `http://127.0.0.1:${address.port}/v1`,
    embeddingApiKey: "test",
    embeddingModel: "embed-test",
    embeddingDim: 4,
  });
  try {
    const result = await search.search(
      [item("deploy", "deploy target is a VPS"), item("tea", "the user drinks tea")],
      "deploy",
      { limit: 2 },
    );
    assert.equal(result.mode, "keyword");
    assert.equal(result.items[0]?.id, "deploy");
  } finally {
    search.index?.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a failed embedding sync is retried on the next query", async () => {
  let calls = 0;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      calls += 1;
      if (calls === 1) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end("{}");
        return;
      }
      const payload = JSON.parse(body) as { input?: string[] };
      const rows = (payload.input ?? []).map((text) => ({
        embedding: text.includes("deploy") ? [1, 0, 0, 0] : [0, 1, 0, 0],
      }));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: rows }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no server address");
  const directory = mkdtempSync(join(tmpdir(), "nova-memory-remote-retry-"));
  const search = createMemorySearch({
    mode: "remote",
    indexPath: join(directory, "vectors.sqlite"),
    embeddingBaseUrl: `http://127.0.0.1:${address.port}/v1`,
    embeddingApiKey: "test",
    embeddingModel: "embed-test",
    embeddingDim: 4,
  });
  try {
    const items = [item("deploy", "deploy target is a VPS"), item("tea", "the user drinks tea")];
    const first = await search.search(items, "deploy", { limit: 2 });
    assert.equal(first.mode, "keyword");
    const second = await search.search(items, "deploy", { limit: 2 });
    assert.equal(second.mode, "hybrid");
    assert.equal(search.status.indexed, 2);
  } finally {
    search.index?.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(directory, { recursive: true, force: true });
  }
});

test("concurrent searches share one vector-index sync", async () => {
  let calls = 0;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      calls += 1;
      const payload = JSON.parse(body) as { input?: string[] };
      const rows = (payload.input ?? []).map(() => ({ embedding: [1, 0, 0, 0] }));
      setTimeout(() => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: rows }));
      }, 20);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no server address");
  const directory = mkdtempSync(join(tmpdir(), "nova-memory-remote-concurrent-"));
  const search = createMemorySearch({
    mode: "remote",
    indexPath: join(directory, "vectors.sqlite"),
    embeddingBaseUrl: `http://127.0.0.1:${address.port}/v1`,
    embeddingApiKey: "test",
    embeddingModel: "embed-test",
    embeddingDim: 4,
  });
  try {
    const items = [item("a", "deploy target"), item("b", "deploy notes")];
    const [first, second] = await Promise.all([
      search.search(items, "deploy", { limit: 2 }),
      search.search(items, "deploy", { limit: 2 }),
    ]);
    assert.equal(first.mode, "hybrid");
    assert.equal(second.mode, "hybrid");
    // One sync batch plus one query embedding per search; a second sync would
    // add a fourth request.
    assert.equal(calls, 3);
  } finally {
    search.index?.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a huge query is capped before ranking and embedding", async () => {
  const directory = mkdtempSync(join(tmpdir(), "nova-memory-query-cap-"));
  const search = createMemorySearch({
    mode: "lexical",
    indexPath: join(directory, "vectors.sqlite"),
    embeddingDim: 256,
  });
  try {
    const items = [item("deploy", "deploy target is a VPS"), item("tea", "the user drinks tea")];
    // Ranking cost is O(terms × items) and the query goes to the embedder, so
    // a pasted document must be truncated to the same result as the cap itself.
    const huge = `deploy ${"noise ".repeat(20_000)}`;
    const cappedResult = await search.search(items, huge, { limit: 2 });
    const truncated = await search.search(items, huge.slice(0, MAX_QUERY_CHARS), { limit: 2 });
    assert.deepEqual(cappedResult.items.map((entry) => entry.id), truncated.items.map((entry) => entry.id));
    assert.equal(cappedResult.items[0]?.id, "deploy");
  } finally {
    search.index?.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("MemorySearch applies a remote reranker before the result limit", async () => {
  const server = createServer((req, res) => {
    req.on("data", () => undefined);
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ results: [{ index: 1, relevance_score: 0.9 }, { index: 0, relevance_score: 0.1 }] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no server address");
  const directory = mkdtempSync(join(tmpdir(), "nova-memory-search-"));
  const search = createMemorySearch({
    mode: "lexical",
    ranking: "tiered",
    indexPath: join(directory, "vectors.sqlite"),
    embeddingDim: 256,
    rerank: {
      mode: "remote",
      baseUrl: `http://127.0.0.1:${address.port}/v1`,
      model: "rerank-test",
      candidates: 10,
    },
  });
  try {
    const items = [item("first", "deploy target is a VPS"), item("second", "deploy notes for Friday")];
    const result = await search.search(items, "deploy", { limit: 2 });
    assert.deepEqual(result.items.map((entry) => entry.id), ["second", "first"]);
    assert.equal(result.reranked, true);
    assert.equal(search.status.rerank, "remote");
  } finally {
    search.index?.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(directory, { recursive: true, force: true });
  }
});
