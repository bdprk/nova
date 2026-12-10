import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { ExecutionRouter } from "./execution-router.ts";
import type { SandboxSettings } from "./types.ts";

describe("ExecutionRouter (per-bot computer)", () => {
  const settings: SandboxSettings = {
    mode: "none",
    image: "nova-agent:latest",
    network: "deny",
    timeoutSeconds: 60,
  };

  it("isolates workspace, containerName, and homeVolume per bot and falls back when no botId", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nova-router-"));
    try {
      const defaultWs = join(dir, "workspace");
      const router = new ExecutionRouter({
        dataDir: dir,
        defaultWorkspaceDir: defaultWs,
        settings,
        userId: "user-alice",
      });

      const fallback = router.resolveTarget();
      const botA = router.resolveTarget("bot-a");
      const botB = router.resolveTarget("bot-b");

      assert.equal(fallback.workspaceDir, defaultWs);
      assert.notEqual(botA.workspaceDir, fallback.workspaceDir);
      assert.notEqual(botA.workspaceDir, botB.workspaceDir);
      assert.notEqual(botA.containerName, botB.containerName);
      assert.notEqual(botA.homeVolume, botB.homeVolume);

      const providerA1 = router.providerFor("bot-a");
      const providerA2 = router.providerFor("bot-a");
      assert.equal(providerA1, providerA2);

      await router.disposeAll();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
