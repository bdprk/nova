import assert from "node:assert/strict";
import test from "node:test";
import type { EntryRecord } from "@earendil-works/pi-durable";
import { extractHistoryEntry, MemoryHistoryStore, validateReadOnlySql } from "./history.ts";

function makeEntry(id: number, kind: string, model0?: Record<string, unknown>, data?: Record<string, unknown>): EntryRecord {
  return {
    id,
    kind,
    ...(model0 ? { model: [model0] } : {}),
    ...(data ? { data } : {}),
  } as unknown as EntryRecord;
}

test("extractHistoryEntry preserves user messages, assistant tool calls with args, and tool results", () => {
  assert.equal(extractHistoryEntry(makeEntry(1, "pi.system", { content: "system prompt" })), undefined);

  const user = extractHistoryEntry(makeEntry(2, "pi.user", { content: "Help me debug the memory leak", timestamp: 1000 }));
  assert.equal(user?.role, "user");
  assert.equal(user?.content, "Help me debug the memory leak");
  assert.equal(user?.createdAt, 1000);

  const assistant = extractHistoryEntry(
    makeEntry(3, "pi.assistant", {
      content: [
        { type: "text", text: "Let me capture a heap profile." },
        { type: "toolCall", name: "bash", arguments: { command: "node --heap-prof worker.mjs" } },
      ],
      timestamp: 2000,
    }),
  );
  assert.equal(assistant?.role, "assistant");
  assert.equal(assistant?.toolName, "bash");
  assert.equal(assistant?.toolCallCount, 1);
  assert.match(assistant?.content ?? "", /\[tool_call: bash\]/);
  assert.match(assistant?.content ?? "", /--heap-prof worker\.mjs/);

  const toolResult = extractHistoryEntry(
    makeEntry(4, "pi.tool-result", {
      toolName: "bash",
      isError: true,
      content: [{ type: "text", text: "FATAL ERROR: Reached heap limit" }],
      timestamp: 3000,
    }),
  );
  assert.equal(toolResult?.role, "tool_result");
  assert.equal(toolResult?.toolName, "bash");
  assert.equal(toolResult?.isError, true);
  assert.equal(toolResult?.content, "FATAL ERROR: Reached heap limit");
});

test("validateReadOnlySql allows SELECT/WITH/EXPLAIN and blocks writes or multi-statements", () => {
  assert.equal(validateReadOnlySql("SELECT * FROM sessions LIMIT 5;").ok, true);
  assert.equal(validateReadOnlySql("-- comment\nWITH s AS (SELECT 1) SELECT * FROM s").ok, true);
  assert.equal(validateReadOnlySql("DELETE FROM sessions").ok, false);
  assert.equal(validateReadOnlySql("SELECT 1; DROP TABLE sessions").ok, false);
  assert.equal(validateReadOnlySql("PRAGMA user_version = 1").ok, false);
  assert.equal(validateReadOnlySql("UPDATE sessions SET title = 'x'").ok, false);
});

test("MemoryHistoryStore supports L1 listSessions, L2 searchHistory (FTS + CJK), readSession, and read-only SQL", async () => {
  const store = new MemoryHistoryStore(":memory:");
  store.open();
  try {
    const entriesA: EntryRecord[] = [
      makeEntry(1, "pi.user", { content: "排查 worker 内存泄漏问题", timestamp: 10_000 }),
      makeEntry(2, "pi.assistant", {
        content: [
          { type: "text", text: "先用 heap-prof 复现一下" },
          { type: "toolCall", name: "bash", arguments: { command: "node --heap-prof --max-old-space-size=512 worker.mjs" } },
        ],
        timestamp: 10_500,
      }),
      makeEntry(3, "pi.tool-result", {
        toolName: "bash",
        isError: false,
        content: "Heap profile written to Heap.20261221.heapprofile",
        timestamp: 11_000,
      }),
      makeEntry(4, "pi.assistant", { content: "找到泄漏点了，是未清理的缓存 Map。", timestamp: 12_000 }),
    ];

    const entriesB: EntryRecord[] = [
      makeEntry(1, "pi.user", { content: "Deploy nova to production", timestamp: 20_000 }),
      makeEntry(2, "pi.assistant", { content: "Deployment complete.", timestamp: 21_000 }),
    ];

    let readCount = 0;
    store.setSyncSource({
      listSessions: async () => [
        { id: "conv-a", title: "Memory Leak Debug", createdAt: 10_000, updatedAt: 12_000 },
        { id: "conv-b", title: "Production Deploy", createdAt: 20_000, updatedAt: 21_000 },
        { id: "conv-c", title: "Archived Chat", createdAt: 5_000, updatedAt: 6_000, archived: true },
      ],
      readEntries: async (id) => {
        readCount += 1;
        if (id === "conv-a") return entriesA;
        if (id === "conv-b") return entriesB;
        return [];
      },
    });

    await store.sync();
    assert.equal(readCount, 3);
    // Second sync with unchanged updatedAt should not re-read conv-a or conv-b.
    await store.sync();
    assert.equal(readCount, 4); // only conv-c had entry_count === 0

    // L1: listSessions
    const sessions = store.listSessions();
    assert.equal(sessions.length, 2);
    assert.equal(sessions[0]?.conversationId, "conv-b");
    assert.equal(sessions[1]?.conversationId, "conv-a");
    assert.equal(sessions[1]?.toolCallCount, 1);
    assert.match(sessions[1]?.summary ?? "", /内存泄漏/);

    const filtered = store.listSessions({ query: "leak" });
    assert.equal(filtered.length, 1);
    assert.equal(filtered[0]?.conversationId, "conv-a");

    // L2: searchHistory (English FTS / command flag)
    const flagHits = store.searchHistory("heap-prof", { toolName: "bash" });
    assert.equal(flagHits.length, 1);
    assert.equal(flagHits[0]?.conversationId, "conv-a");
    assert.equal(flagHits[0]?.entryId, 2);

    // L2: searchHistory (CJK fallback)
    const cjkHits = store.searchHistory("内存泄漏");
    assert.equal(cjkHits.length, 1);
    assert.equal(cjkHits[0]?.entryId, 1);

    // L2: readSession aroundEntryId
    const around = store.readSession("conv-a", { aroundEntryId: 2, limit: 3 });
    assert.equal(around.session?.title, "Memory Leak Debug");
    assert.deepEqual(
      around.entries.map((e) => e.entryId),
      [1, 2, 3],
    );

    // L2: querySql (read-only)
    const sqlRes = store.querySql(
      "SELECT conversation_id, COUNT(*) AS cnt FROM entries WHERE tool_name = 'bash' GROUP BY conversation_id",
    );
    assert.equal(sqlRes.rows.length, 1);
    assert.equal(sqlRes.rows[0]?.conversation_id, "conv-a");
    assert.equal(sqlRes.rows[0]?.cnt, 2);

    assert.throws(() => store.querySql("DELETE FROM entries"), /read-only/i);
  } finally {
    store.close();
  }
});
