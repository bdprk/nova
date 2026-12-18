import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { test } from "node:test";
import { createRemoteReranker } from "./rerank.ts";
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

async function listen(handler: (body: unknown, res: import("node:http").ServerResponse) => void): Promise<{ server: Server; baseUrl: string }> {
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => handler(body.length > 0 ? JSON.parse(body) : undefined, res));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no server address");
  return { server, baseUrl: `http://127.0.0.1:${address.port}/v1` };
}

test("remote reranker sends the query and documents and returns scores by index", async () => {
  let received: unknown;
  const { server, baseUrl } = await listen((body, res) => {
    received = body;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ results: [{ index: 1, relevance_score: 0.95 }, { index: 0, relevance_score: 0.2 }] }));
  });
  try {
    const reranker = createRemoteReranker({ baseUrl, model: "rerank-test", apiKey: "secret" });
    const scores = await reranker.rerank("deploy", [item("a", "deploy notes"), item("b", "release procedure")]);
    assert.deepEqual(received, {
      model: "rerank-test",
      query: "deploy",
      documents: ["fact: deploy notes", "fact: release procedure"],
      top_n: 2,
    });
    assert.equal(scores?.get("a"), 0.2);
    assert.equal(scores?.get("b"), 0.95);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("remote reranker fails soft on an unavailable endpoint", async () => {
  const { server, baseUrl } = await listen((_body, res) => {
    res.writeHead(500, { "content-type": "application/json" });
    res.end("{}");
  });
  try {
    const reranker = createRemoteReranker({ baseUrl, model: "rerank-test" });
    const scores = await reranker.rerank("deploy", [item("a", "deploy notes")]);
    assert.equal(scores, undefined);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
