import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PolicyEngine } from "./engine.ts";

async function engine(): Promise<PolicyEngine> {
  const dir = await mkdtemp(join(tmpdir(), "nova-policy-"));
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

test("a session allow outranks the rule list and is revocable by construction", async () => {
  const policy = await engine();
  assert.equal(policy.evaluate({ tool: "write_file" }).action, "ask");
  policy.allowForSession("write_file");
  assert.deepEqual(policy.evaluate({ tool: "write_file" }), {
    action: "allow",
    ruleId: "session-allow",
    reason: "allowed for this session",
  });
  // It is process state, not config: the rule list did not change.
  assert.equal(policy.getConfig().rules.some((rule) => rule.id === "session-allow"), false);
  assert.deepEqual(policy.sessionAllowlist(), ["write_file"]);
});

test("always-allow appends a visible rule tagged with its approval", async () => {
  const policy = await engine();
  const rule = await policy.allowAlways("edit_file", "approval#abc");
  assert.equal(rule.id, "allow-edit_file");
  const saved = policy.getConfig().rules.find((row) => row.id === "allow-edit_file");
  assert.equal(saved?.action, "allow");
  assert.match(saved?.reason ?? "", /approval#abc/);
  assert.equal(policy.evaluate({ tool: "edit_file" }).ruleId, "allow-edit_file");
});

test("always-allow is idempotent, so two approvals do not duplicate a rule", async () => {
  const policy = await engine();
  await policy.allowAlways("edit_file", "approval#a");
  await policy.allowAlways("edit_file", "approval#b");
  assert.equal(policy.getConfig().rules.filter((row) => row.id === "allow-edit_file").length, 1);
});

test("a session allow does not leak across a reloaded engine", async () => {
  const dir = await mkdtemp(join(tmpdir(), "nova-policy-"));
  const first = new PolicyEngine(join(dir, "policy.json"));
  await first.load();
  first.allowForSession("write_file");
  const second = new PolicyEngine(join(dir, "policy.json"));
  await second.load();
  assert.equal(second.evaluate({ tool: "write_file" }).action, "ask");
});

test("a path prefix cannot be bypassed with .. or . segments", async () => {
  const policy = await engine();
  await policy.save({
    version: 1,
    defaultAction: "allow",
    rules: [{ id: "deny-secrets", match: { pathPrefix: "secrets" }, action: "deny" }],
  });
  // The literal path is denied...
  assert.equal(policy.evaluate({ tool: "read_file", path: "secrets/key" }).action, "deny");
  // ...so is a traversal that resolves into the protected folder, which is the
  // bypass a bare prefix match would have allowed.
  assert.equal(policy.evaluate({ tool: "read_file", path: "docs/../secrets/key" }).action, "deny");
  assert.equal(policy.evaluate({ tool: "read_file", path: "./secrets/./key" }).action, "deny");
  assert.equal(policy.evaluate({ tool: "read_file", path: "a/b/../../secrets/key" }).action, "deny");
  // A sibling folder that merely shares a name prefix is still not matched
  // (no rule fires, so evaluate reports "default" for the caller to fold in).
  assert.equal(policy.evaluate({ tool: "read_file", path: "secretshouse/key" }).action, "default");
  // An absolute Windows path is compared case-insensitively after normalising.
  await policy.save({
    version: 1,
    defaultAction: "allow",
    rules: [{ id: "deny-data", match: { pathPrefix: "C:\\Users\\me\\data" }, action: "deny" }],
  });
  assert.equal(policy.evaluate({ tool: "read_file", path: "c:/users/me/data/x/../secrets/../data/key" }).action, "deny");
});
