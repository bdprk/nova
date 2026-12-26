import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import type { NovaConfig } from "./config.ts";
import { effectiveThinkingLevel, probeModel } from "./models.ts";

function baseConfig(overrides: Partial<NovaConfig>): NovaConfig {
  return {
    host: "127.0.0.1",
    port: 0,
    dataDir: ".",
    workspaceDir: ".",
    thinkingLevel: "off",
    displayName: "nova",
    allowPrivateFetch: true,
    // A directory with no models.json keeps the pi config out of the way.
    piAgentDir: ".",
    sandbox: "none",
    sandboxImage: "none",
    sandboxNetwork: "deny",
    sandboxTimeoutSeconds: 30,
    memoryVectors: "off",
    memoryRanking: "tiered",
    memoryRerank: "off",
    embeddingDim: 256,
    rerankTimeoutMs: 8_000,
    rerankCandidates: 30,
    channelAutoStart: false,
    logEvents: false,
    trustProxy: false,
    schedulerIntervalMs: 60_000,
    channelAskTimeoutMs: 900_000,
    heartbeatEnabled: false,
    heartbeatIntervalMs: 1_800_000,
    quietHoursStart: 23,
    quietHoursEnd: 8,
    heartbeatDailyBudgetUsd: 0.3,
    memoryAutoAcceptConfidence: 0,
    feedbackExportTimeoutMs: 5_000,
    ...overrides,
  };
}

type FakeReply =
  | { kind: "json"; status: number; payload: unknown }
  | { kind: "sse"; text: string };

async function fakeProvider(
  handler: (body: unknown) => FakeReply,
): Promise<{ server: Server; baseUrl: string; seen: unknown[] }> {
  const seen: unknown[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      let body: unknown;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        body = undefined;
      }
      seen.push({ url: req.url, authorization: req.headers.authorization, body });
      const reply = handler(body);
      if (reply.kind === "sse") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(reply.text);
        return;
      }
      res.writeHead(reply.status, { "content-type": "application/json" });
      res.end(JSON.stringify(reply.payload));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return { server, baseUrl: `http://127.0.0.1:${port}/v1`, seen };
}

/** pi's OpenAI adapter streams, so the fake provider has to speak SSE. */
function sseCompletion(content: string): FakeReply {
  const base = { id: "chatcmpl-test", object: "chat.completion.chunk", created: 0, model: "test-model" };
  const chunks = [
    { ...base, choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }] },
    { ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
    {
      ...base,
      choices: [],
      usage: { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 },
    },
  ];
  return {
    kind: "sse",
    text: `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`,
  };
}

test("a working provider is reported as reachable with its reply", async () => {
  const fake = await fakeProvider(() => sseCompletion("pong"));
  try {
    const result = await probeModel(
      baseConfig({
        providerId: "openai",
        modelId: "test-model",
        baseUrl: fake.baseUrl,
        apiKey: "sk-probe",
      }),
      5_000,
    );
    assert.equal(result.ok, true);
    assert.equal(result.model, "openai/test-model");
    assert.equal(result.sample, "pong");
    assert.match(result.detail, /ms/);

    const request = fake.seen[0] as {
      url: string;
      authorization: string;
      body: { max_tokens?: number; max_completion_tokens?: number };
    };
    assert.equal(request.url, "/v1/chat/completions");
    assert.equal(request.authorization, "Bearer sk-probe");
    // A probe must stay cheap: it asks for a handful of tokens, not a page.
    assert.ok((request.body.max_completion_tokens ?? request.body.max_tokens ?? 0) <= 64);
  } finally {
    fake.server.close();
  }
});

test("a rejected key fails with the provider's message, not a generic error", async () => {
  const fake = await fakeProvider(() => ({
    kind: "json",
    status: 401,
    payload: { error: { message: "Incorrect API key provided", type: "invalid_request_error" } },
  }));
  try {
    const result = await probeModel(
      baseConfig({
        providerId: "openai",
        modelId: "test-model",
        baseUrl: fake.baseUrl,
        apiKey: "sk-wrong",
      }),
      5_000,
    );
    assert.equal(result.ok, false);
    assert.match(result.detail, /Incorrect API key/);
    assert.equal(result.sample, undefined);
  } finally {
    fake.server.close();
  }
});

test("a provider that never answers is cut off instead of hanging the panel", async () => {
  const server = createServer(() => {
    // Accept the request and never reply.
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    const startedAt = Date.now();
    const result = await probeModel(
      baseConfig({
        providerId: "openai",
        modelId: "test-model",
        baseUrl: `http://127.0.0.1:${port}/v1`,
        apiKey: "sk-slow",
      }),
      300,
    );
    assert.equal(result.ok, false);
    assert.match(result.detail, /timed out/);
    assert.ok(Date.now() - startedAt < 5_000);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("an unresolvable model fails without any network call", async () => {
  const result = await probeModel(baseConfig({ providerId: "unknown-provider", modelId: "x" }), 1_000);
  assert.equal(result.ok, false);
  assert.equal(result.model, "unresolved");
});

test("an unsupported thinking level clamps down instead of escalating", () => {
  // The shape of Magpie's group/ds entry: only low, high and max are mapped.
  const reasoning = {
    id: "group/ds",
    name: "ds",
    api: "openai-completions",
    provider: "magpie",
    baseUrl: "http://127.0.0.1:3425/v1",
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 16_384,
    thinkingLevelMap: { high: "high", low: "low", max: "max", medium: null, minimal: null, off: null, xhigh: null },
  };
  // pi-ai would turn medium into high; latency-sensitive callers need low.
  assert.equal(effectiveThinkingLevel(reasoning as never, "medium"), "low");
  assert.equal(effectiveThinkingLevel(reasoning as never, "minimal"), "low");
  assert.equal(effectiveThinkingLevel(reasoning as never, "off"), "low");
  assert.equal(effectiveThinkingLevel(reasoning as never, "low"), "low");
  assert.equal(effectiveThinkingLevel(reasoning as never, "high"), "high");
  assert.equal(effectiveThinkingLevel(reasoning as never, undefined), "low");
});

test("a model without reasoning runs at off whatever was requested", () => {
  const plain = {
    id: "stub-model",
    name: "stub-model",
    api: "openai-completions",
    provider: "openai",
    baseUrl: "http://127.0.0.1:1/v1",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 16_384,
  };
  assert.equal(effectiveThinkingLevel(plain as never, "low"), "off");
  assert.equal(effectiveThinkingLevel(plain as never, "medium"), "off");
});
