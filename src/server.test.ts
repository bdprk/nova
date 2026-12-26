import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseRequestUrl, startServer } from "./server.ts";
import type { NovaConfig } from "./config.ts";

test("parseRequestUrl rejects malformed targets and hosts instead of throwing", () => {
  // The exact inputs that used to escape the handler as an unhandled
  // rejection and terminate the process.
  assert.equal(parseRequestUrl("http://[", "127.0.0.1:1", "127.0.0.1:1"), null);
  assert.equal(parseRequestUrl("/", "[", "127.0.0.1:1"), null);
  assert.equal(parseRequestUrl("/api/health", "127.0.0.1:1", "127.0.0.1:1")?.pathname, "/api/health");
  assert.equal(parseRequestUrl(undefined, undefined, "127.0.0.1:1")?.pathname, "/");
  assert.equal(parseRequestUrl("/api/health?q=1", "example.com", "127.0.0.1:1")?.searchParams.get("q"), "1");
});

/** Send one raw request and collect everything the server writes back. */
function rawRequest(port: number, requestText: string): Promise<string> {
  return new Promise((resolve) => {
    const socket = net.connect(port, "127.0.0.1", () => socket.write(requestText));
    let data = "";
    socket.on("data", (chunk) => {
      data += chunk;
    });
    socket.setTimeout(5_000, () => socket.destroy());
    socket.on("close", () => resolve(data));
    socket.on("error", () => resolve(data));
  });
}

test("a malformed request line cannot take the server down", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "nova-server-"));
  const config: NovaConfig = {
    host: "127.0.0.1",
    port: 0,
    dataDir: dir,
    workspaceDir: join(dir, "workspace"),
    thinkingLevel: "off",
    displayName: "tester",
    allowPrivateFetch: false,
    piAgentDir: join(dir, "pi-agent"),
    sandbox: "none",
    sandboxImage: "alpine:3.20",
    sandboxNetwork: "deny",
    sandboxTimeoutSeconds: 300,
    memoryVectors: "lexical",
    memoryRanking: "tiered",
    memoryRerank: "off",
    embeddingDim: 1_536,
    rerankTimeoutMs: 8_000,
    rerankCandidates: 30,
    channelAutoStart: false,
    logEvents: false,
    trustProxy: false,
    schedulerIntervalMs: 30_000,
    channelAskTimeoutMs: 60_000,
    heartbeatEnabled: false,
    heartbeatIntervalMs: 60_000,
    quietHoursStart: 0,
    quietHoursEnd: 6,
    heartbeatDailyBudgetUsd: 5,
    memoryAutoAcceptConfidence: 0,
    feedbackExportTimeoutMs: 8_000,
  };
  const { server, scheduler, registry, auth } = await startServer(config);
  t.after(async () => {
    await scheduler.stop();
    server.closeAllConnections?.();
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    await registry.closeAll();
    auth.store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  assert.ok(port > 0, "server should be listening on an ephemeral port");

  // A malformed absolute-form request target: `new URL` throws on it, and the
  // throw used to leave the async request handler as an unhandled rejection.
  const badTarget = await rawRequest(port, "GET http://[ HTTP/1.1\r\nHost: 127.0.0.1\r\nconnection: close\r\n\r\n");
  assert.match(badTarget, /^HTTP\/1\.1 4\d\d/);

  // A malformed Host header makes even the fallback base invalid.
  const badHost = await rawRequest(port, "GET /api/health HTTP/1.1\r\nHost: [\r\nconnection: close\r\n\r\n");
  assert.match(badHost, /^HTTP\/1\.1 4\d\d/);

  // The process is still serving: the packet above used to end it.
  const health = await fetch(`http://127.0.0.1:${port}/api/health`);
  assert.equal(health.status, 200);

  // Well-formed proxy-style absolute URLs still route normally.
  const proxied = await rawRequest(
    port,
    `GET http://127.0.0.1:${port}/api/health HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nconnection: close\r\n\r\n`,
  );
  assert.match(proxied, /^HTTP\/1\.1 200/);
});