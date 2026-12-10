import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { ExecutionRouter } from "./execution-router.ts";
import type { SandboxSettings } from "./types.ts";

describe("Per-bot execution wiring", () => {
  const settings: SandboxSettings = {
    mode: "none",
    image: "nova-agent:latest",
    network: "deny",
    timeoutSeconds: 60,
  };

  it("statusFor is read-only and does not create bot workspace directories", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nova-wiring-"));
    try {
      const defaultWs = join(dir, "workspace");
      const router = new ExecutionRouter({
        dataDir: dir,
        defaultWorkspaceDir: defaultWs,
        settings,
        userId: "u1",
      });

      const status = router.statusFor("bot-readonly");
      assert.equal(existsSync(status.workspace), false);

      // providerFor materializes the directory only when execution is actually requested.
      router.providerFor("bot-readonly");
      assert.equal(existsSync(status.workspace), true);

      await router.disposeAll();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("isolates containerName and homeVolume across different user shards even without explicit userId", async () => {
    const dirA = mkdtempSync(join(tmpdir(), "nova-user-a-"));
    const dirB = mkdtempSync(join(tmpdir(), "nova-user-b-"));
    try {
      const routerA = new ExecutionRouter({
        dataDir: dirA,
        defaultWorkspaceDir: join(dirA, "workspace"),
        settings,
      });
      const routerB = new ExecutionRouter({
        dataDir: dirB,
        defaultWorkspaceDir: join(dirB, "workspace"),
        settings,
      });

      const statusA = routerA.statusFor("same-bot");
      const statusB = routerB.statusFor("same-bot");
      assert.notEqual(statusA.containerName, statusB.containerName);
      assert.notEqual(statusA.homeVolume, statusB.homeVolume);
      assert.notEqual(statusA.workspace, statusB.workspace);

      await routerA.disposeAll();
      await routerB.disposeAll();
    } finally {
      rmSync(dirA, { recursive: true, force: true });
      rmSync(dirB, { recursive: true, force: true });
    }
  });
});
