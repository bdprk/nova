import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PolicyEngine } from "./engine.ts";

async function engine(): Promise<PolicyEngine> {
  const dir = await mkdtemp(join(tmpdir(), "aedot-policy-"));
  const value = new PolicyEngine(join(dir, "policy.json"));
  await value.load();
  return value;
}

test("default rules allow reads and ask before commands", async () => {
  const policy = await engine();
  assert.equal(policy.evaluate({ tool: "read_file" }).action, "allow");
  assert.deepEqual(policy.evaluate({ tool: "run_command" }), {
    action: "ask",
    ruleId: "ask-run-command",
  });
});

test("the first matching rule wins", async () => {
  const policy = await engine();
  await policy.save({
    version: 1,
    defaultAction: "deny",
    rules: [
      { id: "deny-secrets", match: { pathPrefix: "data/secrets" }, action: "deny" },
      { id: "allow-workspace", match: { pathPrefix: "data/workspace" }, action: "allow" },
    ],
  });
  assert.equal(policy.evaluate({ tool: "read_file", path: "data/secrets/key" }).action, "deny");
  assert.equal(policy.evaluate({ tool: "read_file", path: "data/workspace/notes.md" }).action, "allow");
  assert.deepEqual(policy.evaluate({ tool: "read_file", path: "elsewhere" }), { action: "default" });
});

test("rules can match commands and channels", async () => {
  const policy = await engine();
  await policy.save({
    version: 1,
    defaultAction: "allow",
    rules: [
      {
        id: "ask-rm",
        match: { tool: "run_command", commandPattern: "^rm\\s" },
        action: "ask",
      },
      { id: "deny-wechat-write", match: { tool: "write_file", channel: "wechat" }, action: "deny" },
    ],
  });
  assert.equal(policy.evaluate({ tool: "run_command", command: "rm -rf build" }).action, "ask");
  assert.equal(policy.evaluate({ tool: "run_command", command: "ls" }).action, "default");
  assert.equal(policy.evaluate({ tool: "write_file", channel: "wechat" }).action, "deny");
});

test("invalid policy files are rejected rather than partially applied", async () => {
  const policy = await engine();
  await assert.rejects(
    policy.save({ version: 1, defaultAction: "allow", rules: [{ id: "x", match: {}, action: "maybe" as never }] }),
    /invalid action/,
  );
  assert.equal(policy.evaluate({ tool: "read_file" }).action, "allow");
});
