import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { NovaConfig } from "./config.ts";
import { ChatsDoc } from "./docs.ts";
import { AgentHost } from "./host.ts";

function configIn(dir: string, piDir: string): NovaConfig {
  return {
    host: "127.0.0.1",
    port: 0,
    dataDir: join(dir, "data"),
    workspaceDir: join(dir, "workspace"),
    thinkingLevel: "low",
    displayName: "tester",
    allowPrivateFetch: false,
    piAgentDir: piDir,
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
  };
}

/** A Magpie-shaped reasoning model whose map does not support `medium`. */
function writePiConfig(piDir: string, baseUrl = "http://127.0.0.1:1/v1", modelId = "group/ds"): void {
  const models = {
    providers: {
      magpie: {
        api: "openai-completions",
        apiKey: "test-key",
        baseUrl,
        models: [
          {
            id: modelId,
            name: modelId,
            contextWindow: 1_048_576,
            maxTokens: 393_216,
            reasoning: true,
            thinkingLevelMap: { high: "high", low: "low", max: "max", medium: null, minimal: null, off: null, xhigh: null },
          },
        ],
      },
    },
  };
  const settings = { defaultProvider: "magpie", defaultModel: modelId };
  writeFileSync(join(piDir, "models.json"), JSON.stringify(models));
  writeFileSync(join(piDir, "settings.json"), JSON.stringify(settings));
}

test("a stored medium level is migrated to low and configure clamps down", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nova-thinking-"));
  const piDir = mkdtempSync(join(tmpdir(), "nova-thinking-pi-"));
  try {
    writePiConfig(piDir);
    const config = configIn(dir, piDir);
    const first = await AgentHost.open(config);
    const chat = await first.createChat("legacy");
    assert.equal(chat.agent.thinkingLevel, "low");
    const conv = await first.conversation(chat.id);
    // Simulate an old install whose default was medium on every conversation.
    await conv.configure({ thinkingLevel: "medium" }, first.context);
    await first.root.configure({ thinkingLevel: "medium" }, first.context);
    assert.equal((await conv.agent(first.context)).thinkingLevel, "medium");
    // An upgraded install has no migration flag yet; drop the one a fresh
    // install set so this reopen runs the same one-time sweep.
    await first.harness.commit(async (tx) => {
      const doc = await tx.doc(ChatsDoc);
      delete doc.thinkingLevelMigratedAt;
    }, first.context);
    await first.close();

    // Reopening runs the one-time migration and the model-support clamp.
    const second = await AgentHost.open(config);
    const chats = await second.listChats(true);
    const legacy = chats.find((item) => item.id === chat.id);
    assert.equal(legacy?.agent.thinkingLevel, "low");
    assert.equal((await second.root.agent(second.context)).thinkingLevel, "low");

    // A later explicit choice clamps down too: medium is not supported by this
    // model, and pi-ai would otherwise escalate it to high.
    const effective = await second.configure(chat.id, { thinkingLevel: "medium" });
    assert.equal(effective.thinkingLevel, "low");
    const max = await second.configure(chat.id, { thinkingLevel: "max" });
    assert.equal(max.thinkingLevel, "max");
    await assert.rejects(
      second.configure(chat.id, { thinkingLevel: "bogus" }),
      /Unknown thinking level/,
    );
    await second.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(piDir, { recursive: true, force: true });
  }
});

/** A tiny OpenAI-compatible chat stub that records request bodies. */
async function startStub(seen: unknown[]): Promise<{ server: Server; baseUrl: string }> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      try {
        seen.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        seen.push(undefined);
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      const base = { id: "chatcmpl-test", object: "chat.completion.chunk", created: 0, model: "group/ds" };
      res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ ...base, choices: [], usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 } })}\n\n`);
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return { server, baseUrl: `http://127.0.0.1:${port}/v1` };
}

test("the dynamic clock is the tail of the request system prompt", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nova-prompt-"));
  const piDir = mkdtempSync(join(tmpdir(), "nova-prompt-pi-"));
  const seen: unknown[] = [];
  const stub = await startStub(seen);
  let host: AgentHost | undefined;
  try {
    writePiConfig(piDir, stub.baseUrl);
    host = await AgentHost.open(configIn(dir, piDir));
    const chat = await host.createChat("prompt");
    const first = await host.ask(chat.id, "hello", undefined, 10_000);
    assert.equal(first.status, "done");
    const second = await host.ask(chat.id, "again", undefined, 10_000);
    assert.equal(second.status, "done");
    assert.equal(seen.length, 2);
    const bodies = seen as Array<{ messages: Array<{ role: string; content: string }>; tools?: unknown[] }>;
    const system = bodies[0]!.messages.find((message) => message.role === "system")!.content;
    assert.match(system, /Current local date: \d{4}-\d{2}-\d{2}/);
    assert.ok(system.trimEnd().endsWith("</now>"), "the clock must be the last system section");
    // Everything ahead of the tail clock is the cacheable prefix and must stay
    // byte-identical between turns (the clock itself may cross a minute).
    const beforeClock = (text: string) => text.slice(0, text.indexOf("<now>"));
    const nextSystem = bodies[1]!.messages.find((message) => message.role === "system")!.content;
    assert.equal(beforeClock(nextSystem), beforeClock(system));
    assert.equal(JSON.stringify(bodies[1]!.tools), JSON.stringify(bodies[0]!.tools));
  } finally {
    await host?.close().catch(() => undefined);
    stub.server.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(piDir, { recursive: true, force: true });
  }
});

test("a single-model install moves existing chats to the newly configured model", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nova-model-"));
  const piDir = mkdtempSync(join(tmpdir(), "nova-model-pi-"));
  try {
    writePiConfig(piDir, "http://127.0.0.1:1/v1", "group/ds");
    const first = await AgentHost.open(configIn(dir, piDir));
    const chat = await first.createChat("old model");
    assert.equal(chat.agent.modelId, "group/ds");
    await first.close();

    // The operator points the env/pi config at a faster single model.
    writePiConfig(piDir, "http://127.0.0.1:1/v1", "auto/deepseek-v4.1-flash");
    const second = await AgentHost.open(configIn(dir, piDir));
    const chats = await second.listChats(true);
    const moved = chats.find((item) => item.id === chat.id);
    assert.equal(moved?.agent.modelId, "auto/deepseek-v4.1-flash");
    assert.equal((await second.root.agent(second.context)).model?.modelId, "auto/deepseek-v4.1-flash");
    await second.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(piDir, { recursive: true, force: true });
  }
});
