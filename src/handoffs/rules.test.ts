import assert from "node:assert/strict";
import { test } from "node:test";
import {
  approvalsVisibleTo,
  checkHandoff,
  MAX_ASKS_PER_TURN,
  MAX_DEPTH,
  MAX_FANOUT,
  READ_ONLY_TOOLS,
  resolveGrant,
} from "./rules.ts";

/**
 * The delegation rules are pure, so these hold the contract still without a
 * harness: the boundaries a model must not cross, the default grant, and the
 * approval routing a phone turn depends on.
 */

const allowed = {
  callerBotId: "sable",
  callerDelegateEnabled: true,
  receiverBotId: "atlas",
  sameBot: false,
  depth: 1,
  runningFromCaller: 0,
  askedFromRun: 0,
};

test("a normal handoff is allowed", () => {
  assert.deepEqual(checkHandoff(allowed), { ok: true });
});

test("delegation requires the capability", () => {
  const verdict = checkHandoff({ ...allowed, callerDelegateEnabled: false });
  assert.equal(verdict.ok, false);
});

test("an unknown receiver, the caller itself, depth and fan-out are refused", () => {
  assert.equal(checkHandoff({ ...allowed, receiverBotId: undefined }).ok, false);
  assert.equal(checkHandoff({ ...allowed, sameBot: true }).ok, false);
  assert.equal(checkHandoff({ ...allowed, depth: MAX_DEPTH + 1 }).ok, false);
  assert.equal(checkHandoff({ ...allowed, runningFromCaller: MAX_FANOUT }).ok, false);
});

test("a turn may not decompose past its task budget", () => {
  assert.equal(checkHandoff({ ...allowed, askedFromRun: MAX_ASKS_PER_TURN - 1 }).ok, true);
  assert.equal(checkHandoff({ ...allowed, askedFromRun: MAX_ASKS_PER_TURN }).ok, false);
});

test("depth at the cap is still allowed", () => {
  assert.equal(checkHandoff({ ...allowed, depth: MAX_DEPTH }).ok, true);
});

test("an empty grant is the read-only default, deduped and trimmed", () => {
  assert.deepEqual(resolveGrant(undefined), [...READ_ONLY_TOOLS]);
  assert.deepEqual(resolveGrant([" read_file ", "read_file", "", "fetch_url"]), [...READ_ONLY_TOOLS]);
  assert.deepEqual(resolveGrant(["write_file"]), [...READ_ONLY_TOOLS, "write_file"]);
});

test("a channel sees its own approvals and a running handoff's receiver approvals", () => {
  const visible = approvalsVisibleTo({
    conversationId: "9",
    approvals: [
      { id: "own", conversationId: "9", tool: "write_file", summary: "own", status: "pending" },
      { id: "delegated", conversationId: "10", tool: "write_file", summary: "delegated", status: "pending" },
      { id: "elsewhere", conversationId: "11", tool: "run_command", summary: "other", status: "pending" },
      { id: "settled", conversationId: "10", tool: "edit_file", summary: "settled", status: "allowed" },
    ],
    handoffs: [
      { fromConversationId: "9", toConversationId: "10", status: "running" },
      { fromConversationId: "12", toConversationId: "13", status: "running" },
    ],
  });
  assert.deepEqual(visible.map((item) => item.id), ["own", "delegated"]);
});

test("a finished handoff no longer exposes its receiver approvals", () => {
  const visible = approvalsVisibleTo({
    conversationId: "9",
    approvals: [{ id: "delegated", conversationId: "10", tool: "write_file", summary: "x", status: "pending" }],
    handoffs: [{ fromConversationId: "9", toConversationId: "10", status: "done" }],
  });
  assert.equal(visible.length, 0);
});