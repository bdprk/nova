import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  MemlogBackend,
  isValidMemlogEventId,
  memlogMapQueue,
  memlogRoleFor,
  memlogSessionFor,
  memlogWeightFor,
  parseMemlogSearchJson,
  sanitizeMemlogSegment,
  type MemlogRunner,
  type RunOutcome,
} from "./memlog.ts";
import { createMemorySearch } from "./search.ts";
import type { MemoryItem } from "./types.ts";

// ---------------------------------------------------------------------------
// A scripted runner: records every invocation and replays canned outcomes.
// ---------------------------------------------------------------------------

type ScriptedRunner = MemlogRunner & { calls: Array<{ binary: string; args: string[]; timeoutMs: number }> };

function scriptedRunner(outcomes: RunOutcome[]): ScriptedRunner {
  let index = 0;
  const calls: Array<{ binary: string; args: string[]; timeoutMs: number }> = [];
  const runner = async (binary: string, args: readonly string[], timeoutMs: number): Promise<RunOutcome> => {
    calls.push({ binary, args: [...args], timeoutMs });
    const next = outcomes[Math.min(index, outcomes.length - 1)];
    index += 1;
    return next;
  };
  return Object.assign(runner, { calls });
}

function ok(stdout: string): RunOutcome {
  return { code: 0, stdout, stderr: "" };
}

function item(id: string, text: string, extra: Partial<MemoryItem> = {}): MemoryItem {
  return {
    id,
    text,
    kind: "fact",
    scope: "account",
    tags: [],
    source: "user",
    confidence: 1,
    createdAt: 0,
    updatedAt: 0,
    useCount: 0,
    revision: 1,
    ...extra,
  };
}

// ---------------------------------------------------------------------------
// Event-id validation
// ---------------------------------------------------------------------------

test("event ids accept the documented shape and reject everything else", () => {
  assert.equal(isValidMemlogEventId("evt_abc123"), true);
  assert.equal(isValidMemlogEventId("evt_1700000000000_3"), true);
  assert.equal(isValidMemlogEventId(`evt_${"a".repeat(120)}`), true);
  // A stray word from stdout must never pass as an id.
  assert.equal(isValidMemlogEventId("garbage"), false);
  assert.equal(isValidMemlogEventId("team_2024-01:run.7"), false);
  assert.equal(isValidMemlogEventId(""), false);
  assert.equal(isValidMemlogEventId("evt_"), false);
  assert.equal(isValidMemlogEventId("_leading"), false);
  assert.equal(isValidMemlogEventId("with space"), false);
  assert.equal(isValidMemlogEventId("path/traversal"), false);
  assert.equal(isValidMemlogEventId("--flag"), false);
  assert.equal(isValidMemlogEventId(`evt_${"a".repeat(121)}`), false);
  assert.equal(isValidMemlogEventId("evt_\u4e2d\u6587"), false);
  assert.equal(isValidMemlogEventId(42), false);
  assert.equal(isValidMemlogEventId(undefined), false);
});

// ---------------------------------------------------------------------------
// Search output parsing — memlog's stdout is untrusted input
// ---------------------------------------------------------------------------

test("parseMemlogSearchJson maps documented hits and converts seconds to ms", () => {
  const hits = parseMemlogSearchJson(
    JSON.stringify([
      {
        event_id: "evt_a",
        session_id: "nova-account",
        project_root: "",
        timestamp: 1_700_000_000,
        score: 3.5,
        stale: true,
        snippet: "deploy target",
        touched_files: "",
        age_days: 12.5,
        stale_hint: "stale",
      },
    ]),
  );
  assert.equal(hits.length, 1);
  assert.deepEqual(hits[0], {
    eventId: "evt_a",
    sessionId: "nova-account",
    timestampMs: 1_700_000_000_000,
    score: 3.5,
    snippet: "deploy target",
    stale: true,
  });
});

test("parseMemlogSearchJson skips malformed entries without trusting any of them", () => {
  const hits = parseMemlogSearchJson(
    JSON.stringify([
      null,
      42,
      "string",
      { score: 1 }, // no event id
      { event_id: "bad id" }, // invalid id shape
      { event_id: "evt_ok", timestamp: "now", score: NaN, stale: "yes", snippet: 7 },
    ]),
  );
  assert.equal(hits.length, 1);
  assert.equal(hits[0]?.eventId, "evt_ok");
  assert.equal(hits[0]?.timestampMs, 0);
  assert.equal(hits[0]?.score, 0);
  assert.equal(hits[0]?.snippet, "");
  assert.equal(hits[0]?.stale, false);
});

test("parseMemlogSearchJson caps the list and snippet size", () => {
  const many = Array.from({ length: 80 }, (_, i) => ({
    event_id: `evt_${i}`,
    snippet: "x".repeat(9_000),
  }));
  const hits = parseMemlogSearchJson(JSON.stringify(many));
  assert.equal(hits.length, 50);
  assert.ok((hits[0]?.snippet.length ?? 0) <= 4_000);
});

test("parseMemlogSearchJson returns empty for non-arrays and broken JSON", () => {
  assert.deepEqual(parseMemlogSearchJson("not json"), []);
  assert.deepEqual(parseMemlogSearchJson(JSON.stringify({ hits: [] })), []);
  assert.deepEqual(parseMemlogSearchJson(""), []);
});

// ---------------------------------------------------------------------------
// Mapping helpers
// ---------------------------------------------------------------------------

test("memlogRoleFor maps kinds and sources onto memlog roles", () => {
  assert.equal(memlogRoleFor({ kind: "decision", source: "user" }), "decision");
  assert.equal(memlogRoleFor({ kind: "fact", source: "user" }), "user");
  assert.equal(memlogRoleFor({ kind: "fact", source: "agent" }), "assistant");
});

test("memlogWeightFor keeps nova inside the documented 1.0-1.5 band", () => {
  assert.equal(memlogWeightFor({ kind: "decision", confidence: 0.2 }), 1.5);
  assert.equal(memlogWeightFor({ kind: "fact", confidence: 0 }), 1);
  assert.equal(memlogWeightFor({ kind: "fact", confidence: 1 }), 1.5);
  assert.equal(memlogWeightFor({ kind: "fact", confidence: 0.5 }), 1.25);
  assert.equal(memlogWeightFor({ kind: "fact", confidence: Number.NaN }), 1.5);
  assert.equal(memlogWeightFor({ kind: "fact", confidence: 5 }), 1.5);
  assert.equal(memlogWeightFor({ kind: "fact", confidence: -3 }), 1);
});

test("sanitizeMemlogSegment strips unsafe characters and bounds the length", () => {
  assert.equal(sanitizeMemlogSegment("group 1/fé"), "group_1_f_");
  assert.equal(sanitizeMemlogSegment(""), "unknown");
  assert.equal(sanitizeMemlogSegment("x".repeat(200)).length, 96);
});

test("memlogSessionFor keeps scope namespaces readable and bounded", () => {
  assert.equal(memlogSessionFor({ scope: "account" }), "nova-account");
  assert.equal(memlogSessionFor({ scope: "group", groupId: "g1" }), "nova-group-g1");
  assert.equal(memlogSessionFor({ scope: "group" }), "nova-account");
  assert.equal(memlogSessionFor({ scope: "bot", botId: "b1" }), "nova-bot-b1");
  assert.equal(memlogSessionFor({ scope: "conversation", conversationId: "c1" }), "nova-conv-c1");
});

// ---------------------------------------------------------------------------
// Backend gating and CLI contract
// ---------------------------------------------------------------------------

test("builtin mode never spawns and reports disabled", async () => {
  const runner = scriptedRunner([ok("")]);
  const backend = new MemlogBackend({ backend: "builtin", binary: "memlog", dataDir: "/tmp/x", runner });
  assert.equal(backend.enabled, false);
  assert.equal(await backend.record({ text: "hello", sessionId: "nova-account" }), undefined);
  assert.deepEqual(await backend.search("hello"), []);
  assert.equal(await backend.retract("evt_a"), false);
  assert.equal(await backend.sleepAuto(), false);
  assert.equal(await backend.health(), undefined);
  assert.equal(runner.calls.length, 0);
});

test("auto mode stays disabled while the binary is missing", async () => {
  const directory = mkdtempSync(join(tmpdir(), "nova-memlog-"));
  try {
    const runner = scriptedRunner([ok("")]);
    const backend = new MemlogBackend({
      backend: "auto",
      binary: join(directory, "definitely-missing"),
      dataDir: directory,
      runner,
    });
    assert.equal(backend.enabled, false);
    assert.equal(await backend.record({ text: "hello", sessionId: "nova-account" }), undefined);
    assert.equal(runner.calls.length, 0);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("auto mode enables when the configured binary exists", async () => {
  const directory = mkdtempSync(join(tmpdir(), "nova-memlog-"));
  try {
    const binary = join(directory, "memlog.exe");
    writeFileSync(binary, "");
    const backend = new MemlogBackend({ backend: "auto", binary, dataDir: directory });
    assert.equal(backend.enabled, true);
    assert.deepEqual(backend.status(), { mode: "auto", enabled: true, binary, dataDir: directory });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("record builds a safe argv and returns the printed event id", async () => {
  const runner = scriptedRunner([ok("evt_123\n")]);
  const backend = new MemlogBackend({ backend: "memlog", binary: "memlog", dataDir: "/data", runner });
  const eventId = await backend.record({
    text: "  deploy target is a VPS  ",
    role: "decision",
    weight: 1.5,
    sessionId: "nova-account",
  });
  assert.equal(eventId, "evt_123");
  assert.equal(runner.calls.length, 1);
  const call = runner.calls[0];
  assert.equal(call?.args[0], "record");
  assert.deepEqual(call?.args.slice(1, 3), ["--data-dir", "/data"]);
  assert.equal(call?.args[call.args.indexOf("--content") + 1], "deploy target is a VPS");
  assert.equal(call?.args[call.args.indexOf("--role") + 1], "decision");
  assert.equal(call?.args[call.args.indexOf("--weight") + 1], "1.500");
  assert.equal(call?.args[call.args.indexOf("--session") + 1], "nova-account");
  assert.equal(call?.args.includes("--supersedes"), false);
});

test("record rejects empty, oversized, or wrongly-typed input without spawning", async () => {
  const runner = scriptedRunner([ok("evt_1")]);
  const backend = new MemlogBackend({ backend: "memlog", binary: "memlog", dataDir: "/data", runner });
  assert.equal(await backend.record({ text: "   ", sessionId: "nova-account" }), undefined);
  assert.equal(await backend.record({ text: "x".repeat(17_000), sessionId: "nova-account" }), undefined);
  assert.equal(runner.calls.length, 0);
});

test("record only forwards supersedes when the id is well-formed", async () => {
  const runner = scriptedRunner([ok("evt_2\n")]);
  const backend = new MemlogBackend({ backend: "memlog", binary: "memlog", dataDir: "/data", runner });
  assert.equal(await backend.record({ text: "a", sessionId: "s", supersedes: "../evil" }), "evt_2");
  assert.equal(runner.calls[0]?.args.includes("--supersedes"), false);
  assert.equal(await backend.record({ text: "b", sessionId: "s", supersedes: "evt_old" }), "evt_2");
  assert.equal(runner.calls[1]?.args[runner.calls[1]!.args.indexOf("--supersedes") + 1], "evt_old");
});

test("record clamps the weight and ignores garbage stdout ids", async () => {
  const runner = scriptedRunner([ok("evt_3\n"), ok("garbage\n"), ok("")]);
  const backend = new MemlogBackend({ backend: "memlog", binary: "memlog", dataDir: "/data", runner });
  assert.equal(await backend.record({ text: "a", sessionId: "s", weight: 99 }), "evt_3");
  assert.equal(runner.calls[0]?.args[runner.calls[0]!.args.indexOf("--weight") + 1], "10.000");
  assert.equal(await backend.record({ text: "a", sessionId: "s" }), undefined);
  assert.equal(await backend.record({ text: "a", sessionId: "s" }), undefined);
});

test("search passes a capped query and parses hits; failures yield empty", async () => {
  const runner = scriptedRunner([
    ok(JSON.stringify([{ event_id: "evt_a", score: 2 }])),
    { code: 1, stdout: "", stderr: "boom" },
  ]);
  const backend = new MemlogBackend({ backend: "memlog", binary: "memlog", dataDir: "/data", runner });
  const hits = await backend.search("  " + "q".repeat(5_000) + "  ", 999);
  assert.equal(hits.length, 1);
  assert.equal(hits[0]?.eventId, "evt_a");
  assert.equal(runner.calls[0]?.args[runner.calls[0]!.args.indexOf("--query") + 1].length, 2_000);
  assert.equal(runner.calls[0]?.args[runner.calls[0]!.args.indexOf("--limit") + 1], "50");
  assert.deepEqual(await backend.search("   "), []);
  assert.equal(runner.calls.length, 1);
  assert.deepEqual(await backend.search("boom"), []);
});

test("retract and sleep gate on id validity and report outcomes", async () => {
  const runner = scriptedRunner([ok(""), ok("")]);
  const backend = new MemlogBackend({ backend: "memlog", binary: "memlog", dataDir: "/data", runner });
  assert.equal(await backend.retract("bad id"), false);
  assert.equal(runner.calls.length, 0);
  assert.equal(await backend.retract("evt_a"), true);
  assert.equal(runner.calls[0]?.args[0], "retract");
  assert.equal(runner.calls[0]?.args[runner.calls[0]!.args.indexOf("--event") + 1], "evt_a");
  assert.equal(await backend.sleepAuto(), true);
  assert.equal(runner.calls[1]?.args[0], "sleep");
});

test("health parses an object and rejects arrays or broken JSON", async () => {
  const runner = scriptedRunner([ok('{"events":42}'), ok("[]"), ok("nope")]);
  const backend = new MemlogBackend({ backend: "memlog", binary: "memlog", dataDir: "/data", runner });
  assert.deepEqual(await backend.health(), { events: 42 });
  assert.equal(await backend.health(), undefined);
  assert.equal(await backend.health(), undefined);
});

test("backend failures warn once, then stay quiet", async () => {
  const runner = scriptedRunner([{ code: 1, stdout: "", stderr: "disk on fire" }]);
  const backend = new MemlogBackend({ backend: "memlog", binary: "memlog", dataDir: "/data", runner });
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (message?: unknown) => {
    warnings.push(String(message));
  };
  try {
    await backend.search("first");
    await backend.search("second");
    await backend.record({ text: "x", sessionId: "s" });
  } finally {
    console.warn = originalWarn;
  }
  assert.equal(warnings.length, 1);
  assert.match(warnings[0] ?? "", /memlog backend failed/);
  assert.match(warnings[0] ?? "", /disk on fire/);
});

test("timeout is clamped into the documented band", () => {
  assert.equal(new MemlogBackend({ backend: "builtin", dataDir: "", timeoutMs: 1 }).timeoutMs, 1_000);
  assert.equal(new MemlogBackend({ backend: "builtin", dataDir: "", timeoutMs: 999_999 }).timeoutMs, 120_000);
  assert.equal(new MemlogBackend({ backend: "builtin", dataDir: "", timeoutMs: Number.NaN }).timeoutMs, 10_000);
});

// ---------------------------------------------------------------------------
// Backlog mirroring
// ---------------------------------------------------------------------------

test("memlogMapQueue processes every item even when some workers throw", async () => {
  const seen: string[] = [];
  await memlogMapQueue([1, 2, 3, 4, 5], async (value) => {
    seen.push(String(value));
    if (value === 2) throw new Error("nope");
  });
  assert.deepEqual(seen.sort(), ["1", "2", "3", "4", "5"]);
});

// ---------------------------------------------------------------------------
// MemorySearch integration: memlog ranks, nova decides visibility
// ---------------------------------------------------------------------------

function searchWithBackend(outcomes: RunOutcome[], memlogOn = true) {
  const runner = scriptedRunner(outcomes);
  const backend = new MemlogBackend({
    backend: memlogOn ? "memlog" : "builtin",
    binary: "memlog",
    dataDir: "/data",
    runner,
  });
  return { backend, runner };
}

test("memlog hits decide recall order and the built-in ranker fills the rest", async () => {
  const directory = mkdtempSync(join(tmpdir(), "nova-memlog-search-"));
  try {
    const { backend } = searchWithBackend([
      ok(
        JSON.stringify([
          { event_id: "evt_b", timestamp: 10, score: 9, snippet: "b" },
          { event_id: "evt_a", timestamp: 9, score: 8, snippet: "a" },
        ]),
      ),
    ]);
    const search = createMemorySearch({ mode: "off", indexPath: join(directory, "v.sqlite"), embeddingDim: 8, memlog: backend });
    const items = [
      item("a", "deploy target is a VPS", { memlogEventId: "evt_a" }),
      item("b", "deploy target moved to bare metal", { memlogEventId: "evt_b" }),
      // Matches the query but has no memlog mapping: it can only arrive via the
      // built-in fill, which proves the hybrid path works.
      item("c", "deploy target checklist for launch", {}),
    ];
    const result = await search.search(items, "deploy target", { limit: 3 });
    assert.equal(result.mode, "memlog");
    assert.deepEqual(result.items.map((entry) => entry.id), ["b", "a", "c"]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("pending memories stay invisible even when memlog ranks them first", async () => {
  const directory = mkdtempSync(join(tmpdir(), "nova-memlog-pending-"));
  try {
    const { backend } = searchWithBackend([
      ok(JSON.stringify([{ event_id: "evt_p", timestamp: 10, score: 9, snippet: "p" }])),
    ]);
    const search = createMemorySearch({ mode: "off", indexPath: join(directory, "v.sqlite"), embeddingDim: 8, memlog: backend });
    const items = [
      item("p", "deploy target is a VPS", { memlogEventId: "evt_p", pending: true }),
      item("k", "deploy target is a VPS", { memlogEventId: "evt_k" }),
    ];
    const result = await search.search(items, "deploy target", { limit: 5 });
    assert.equal(result.items.some((entry) => entry.id === "p"), false);
    assert.equal(result.items.some((entry) => entry.id === "k"), true);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("memlog failures and unmapped hits fall through to the built-in ranker", async () => {
  const directory = mkdtempSync(join(tmpdir(), "nova-memlog-fallback-"));
  try {
    const items = [item("a", "deploy target is a VPS"), item("b", "deploy target moved to bare metal")];
    const failing = searchWithBackend([{ code: 1, stdout: "", stderr: "down" }]);
    const failingSearch = createMemorySearch({
      mode: "off",
      indexPath: join(directory, "v1.sqlite"),
      embeddingDim: 8,
      memlog: failing.backend,
    });
    const failed = await failingSearch.search(items, "deploy target", { limit: 2 });
    assert.notEqual(failed.mode, "memlog");
    assert.ok(failed.items.length > 0);

    const unmapped = searchWithBackend([ok(JSON.stringify([{ event_id: "evt_ghost" }]))]);
    const unmappedSearch = createMemorySearch({
      mode: "off",
      indexPath: join(directory, "v2.sqlite"),
      embeddingDim: 8,
      memlog: unmapped.backend,
    });
    const ghosted = await unmappedSearch.search(items, "deploy target", { limit: 2 });
    assert.notEqual(ghosted.mode, "memlog");
    assert.ok(ghosted.items.length > 0);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("MemorySearch status exposes the memlog backend wiring even when disabled", () => {
  const directory = mkdtempSync(join(tmpdir(), "nova-memlog-status-"));
  try {
    const { backend } = searchWithBackend([ok("")], false);
    const search = createMemorySearch({
      mode: "off",
      indexPath: join(directory, "v.sqlite"),
      embeddingDim: 8,
      memlog: backend,
    });
    assert.equal(search.status.memlog?.mode, "builtin");
    assert.equal(search.status.memlog?.enabled, false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});