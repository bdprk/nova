import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PolicyEngine } from "../policy/engine.ts";
import {
  MAX_RESULT_CHARS,
  createGuardExtension,
  effectiveAction,
  limitResultContent,
  policyContextFor,
} from "./guard.ts";

async function policyWith(rules: Parameters<PolicyEngine["save"]>[0]): Promise<PolicyEngine> {
  const dir = await mkdtemp(join(tmpdir(), "nova-guard-"));
  const engine = new PolicyEngine(join(dir, "policy.json"));
  await engine.load();
  await engine.save(rules);
  return engine;
}

type BeforeTool = (call: unknown, api?: unknown) => { block?: string; arguments?: Record<string, unknown> } | undefined | Promise<{ block?: string; arguments?: Record<string, unknown> } | undefined>;
type AfterTool = (call: unknown, result: unknown) => unknown;

function hooksOf(extension: ReturnType<typeof createGuardExtension>): {
  beforeTool: BeforeTool;
  afterTool: AfterTool;
} {
  const handlers = (extension.hooks?.[0]?.handlers ?? {}) as { beforeTool: BeforeTool; afterTool: AfterTool };
  return handlers;
}

test("policy context reads only the documented argument names", () => {
  assert.deepEqual(policyContextFor({ name: "read_file", arguments: { path: "notes.md" } }).path, "notes.md");
  // A tool that carries its path under another key must not match a path rule.
  assert.equal(policyContextFor({ name: "read_file", arguments: { file: "secrets.txt" } }).path, undefined);
  assert.equal(policyContextFor({ name: "run_command", arguments: { command: "ls" } }).command, "ls");
  assert.equal(policyContextFor({ name: "fetch_url", arguments: { url: "https://example.com" } }).url, "https://example.com");
  // An unrelated tool must not pick up a path from an argument it happens to share.
  assert.equal(policyContextFor({ name: "remember", arguments: { path: "notes.md" } }).path, undefined);
});

test("default resolves to defaultAction instead of allow", () => {
  assert.equal(effectiveAction({ action: "default" }, "deny"), "deny");
  assert.equal(effectiveAction({ action: "default" }, "ask"), "ask");
  assert.equal(effectiveAction({ action: "default" }, "allow"), "allow");
  assert.equal(effectiveAction({ action: "deny", ruleId: "x" }, "allow"), "deny");
});

test("a deny rule blocks the call before it runs", async () => {
  const policy = await policyWith({
    version: 1,
    defaultAction: "allow",
    rules: [{ id: "deny-secrets", match: { tool: "read_file", pathPrefix: "secrets" }, action: "deny" }],
  });
  const { beforeTool } = hooksOf(createGuardExtension(policy));
  const blocked = await beforeTool({ name: "read_file", arguments: { path: "secrets/key.txt" } });
  assert.match(blocked?.block ?? "", /denied by policy/);
  assert.match(blocked?.block ?? "", /deny-secrets/);
  assert.equal(await beforeTool({ name: "read_file", arguments: { path: "notes.md" } }), undefined);
});

test("defaultAction deny blocks tools no rule mentions", async () => {
  const policy = await policyWith({ version: 1, defaultAction: "deny", rules: [] });
  const { beforeTool } = hooksOf(createGuardExtension(policy));
  assert.match((await beforeTool({ name: "web_search", arguments: {} }))?.block ?? "", /denied by policy/);
});

test("ask blocks a tool that cannot ask, but not one that gates itself", async () => {
  const policy = await policyWith({
    version: 1,
    defaultAction: "allow",
    rules: [
      { id: "ask-mcp", match: { tool: "mcp_call" }, action: "ask" },
      { id: "ask-write", match: { tool: "write_file" }, action: "ask" },
    ],
  });
  const { beforeTool } = hooksOf(createGuardExtension(policy));
  assert.match((await beforeTool({ name: "mcp_call", arguments: {} }))?.block ?? "", /requires approval/);
  // write_file shows its own approval card, so the guard must step aside.
  assert.equal(await beforeTool({ name: "write_file", arguments: { path: "a.md" } }), undefined);
});

test("a policy that cannot be evaluated fails closed", async () => {
  const policy = await policyWith({ version: 1, defaultAction: "allow", rules: [] });
  policy.evaluate = () => {
    throw new Error("broken rule");
  };
  const { beforeTool } = hooksOf(createGuardExtension(policy));
  assert.match((await beforeTool({ name: "read_file", arguments: { path: "a.md" } }))?.block ?? "", /policy evaluation failed/);
});

test("oversized results are cut with a marker the model can see", () => {
  const long = "x".repeat(MAX_RESULT_CHARS + 500);
  const result = limitResultContent({ output: [{ type: "text", text: long }] });
  const text = (result.output?.[0] as { text: string }).text;
  assert.ok(text.length < long.length);
  assert.match(text, /truncated at 24000 characters/);
  assert.equal(text.startsWith("x".repeat(100)), true);
});

test("a result under the cap is returned untouched", () => {
  const original = { output: [{ type: "text", text: "short" }], details: { ok: true } };
  assert.equal(limitResultContent(original), original);
});

test("images survive truncation and later text is dropped", () => {
  const result = limitResultContent(
    {
      output: [
        { type: "text", text: "a".repeat(MAX_RESULT_CHARS) },
        { type: "image", data: "…" },
        { type: "text", text: "tail" },
      ],
    },
    10,
  );
  const types = (result.output ?? []).map((part) => part.type);
  assert.deepEqual(types, ["text", "image"]);
  assert.match((result.output?.[0] as { text: string }).text, /truncated/);
});
