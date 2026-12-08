import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SandboxManager } from "./manager.ts";
import type { SandboxMode, SandboxSettings } from "./types.ts";

async function manager(mode: SandboxMode, overrides: Partial<SandboxSettings> = {}): Promise<SandboxManager> {
  const dir = await mkdtemp(join(tmpdir(), "aedot-sandbox-"));
  return new SandboxManager({
    dataDir: dir,
    workspaceDir: join(dir, "workspace"),
    settings: {
      mode,
      image: "alpine:3.20",
      network: "deny",
      timeoutSeconds: 300,
      ...overrides,
    },
  });
}

test("none is disabled and refuses to run", async () => {
  const sandbox = await manager("none");
  const status = sandbox.status();
  assert.equal(status.mode, "none");
  assert.equal(status.available, false);
  assert.equal(status.isolated, false);
  await assert.rejects(() => sandbox.run({ command: "echo hi" }), /unavailable|disabled/i);
  await sandbox.dispose();
});

test("local is available but never claims isolation", async () => {
  const sandbox = await manager("local");
  const status = sandbox.status();
  assert.equal(status.mode, "local");
  assert.equal(status.isolated, false);
  assert.doesNotMatch(status.detail ?? "", /isolat(ed|ion) boundary/i);
  await sandbox.dispose();
});

test("opensandbox without a control plane is unavailable and does not fall back", async () => {
  const sandbox = await manager("opensandbox");
  const status = sandbox.status();
  assert.equal(status.mode, "opensandbox");
  assert.equal(status.available, false);
  assert.equal(status.isolated, true);
  assert.match(status.detail ?? "", /server|control plane|AEDOT_SANDBOX_SERVER/i);
  await assert.rejects(() => sandbox.run({ command: "echo hi" }), /unavailable/i);
  await sandbox.dispose();
});

test("microsandbox reports an isolated microVM with the guest workspace", async () => {
  const sandbox = await manager("microsandbox");
  const status = sandbox.status();
  assert.equal(status.mode, "microsandbox");
  assert.equal(status.isolated, true);
  assert.equal(status.guestWorkspace, "/workspace");
  assert.equal(status.image, "alpine:3.20");
  assert.equal(status.network, "deny");
  assert.ok(status.detail && status.detail.length > 0);
  await sandbox.dispose();
});

test("microsandbox refuses to run when the runtime is missing", async () => {
  const sandbox = await manager("microsandbox");
  if (sandbox.status().available) return; // Runtime installed; covered by the live probe.
  await assert.rejects(() => sandbox.run({ command: "echo hi" }), /unavailable|runtime/i);
  await sandbox.dispose();
});
