import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { McpManager } from "./manager.ts";

async function withManager(
  servers: Record<string, unknown>,
  run: (manager: McpManager) => Promise<void>,
): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "nova-mcp-"));
  const configPath = join(directory, "servers.json");
  await writeFile(configPath, JSON.stringify({ mcpServers: servers }), "utf8");
  const manager = new McpManager(configPath, join(directory, "oauth"));
  try {
    await manager.load();
    await run(manager);
  } finally {
    await manager.close();
    await rm(directory, { recursive: true, force: true });
  }
}

test("status lists configured servers with transport and enabled state", async () => {
  await withManager(
    {
      files: { command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem", "."] },
      remote: { type: "http", url: "https://mcp.example.com/mcp", enabled: false },
    },
    async (manager) => {
      const statuses = manager.getStatuses();
      assert.deepEqual(
        statuses.map((status) => [status.name, status.transport, status.enabled, status.connected]),
        [
          ["files", "stdio", true, false],
          ["remote", "http", false, false],
        ],
      );
      assert.equal(statuses[0]?.needsSignIn, undefined);
    },
  );
});

test("sign-in refuses a stdio server", async () => {
  await withManager({ files: { command: "npx" } }, async (manager) => {
    await assert.rejects(manager.startSignIn("files"), /not an HTTP server/);
  });
});

test("sign-in refuses a disabled server", async () => {
  await withManager(
    { remote: { type: "http", url: "https://mcp.example.com/mcp", enabled: false } },
    async (manager) => {
      await assert.rejects(manager.startSignIn("remote"), /disabled/);
    },
  );
});

test("an invalid entry keeps its config error and is skipped by connect-all", async () => {
  await withManager({ broken: { type: "http" } }, async (manager) => {
    const [status] = manager.getStatuses();
    assert.equal(status?.name, "broken");
    assert.match(status?.error ?? "", /url|command/i);
    await manager.connect();
  });
});

test("unknown servers are a not-found error", async () => {
  await withManager({}, async (manager) => {
    assert.deepEqual(manager.getStatuses(), []);
    await assert.rejects(manager.startSignIn("ghost"), /Unknown MCP server/);
    await assert.rejects(manager.signOut("ghost"), /Unknown MCP server/);
  });
});
