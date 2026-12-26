import assert from "node:assert/strict";
import test from "node:test";
import type { EntryRecord } from "@earendil-works/pi-durable";
import { createHashEmbeddingProvider, type EmbeddingProvider } from "./embeddings.ts";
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

test("searchHistory survives punctuation-only queries and querySql caps rows inside SQLite", () => {
  const store = new MemoryHistoryStore(":memory:");
  store.open();
  try {
    // A query made only of quote characters used to build an empty LIKE clause
    // list and throw a SQL syntax error out of the search tool.
    assert.deepEqual(store.searchHistory("\"\""), []);
    assert.deepEqual(store.searchHistory("\""), []);

    store.ingestSession(
      { id: "big-1", title: "Big Session", createdAt: 1000, updatedAt: 2000 },
      Array.from({ length: 30 }, (_, index) =>
        makeEntry(index + 1, "pi.user", { content: `row ${index} padding ${"x".repeat(200)}`, timestamp: 1000 + index }),
      ),
    );

    // The row cap must be enforced by SQLite itself, not by slicing an
    // unbounded result set afterwards.
    const capped = store.querySql("SELECT content FROM entries", { limit: 5 });
    assert.equal(capped.rows.length, 5);
    assert.equal(capped.truncated, true);

    const exact = store.querySql("SELECT content FROM entries", { limit: 100 });
    assert.equal(exact.rows.length, 30);
    assert.equal(exact.truncated, false);

    // Re-ingesting the same entries must not duplicate FTS hits.
    store.ingestSession(
      { id: "big-1", title: "Big Session", createdAt: 1000, updatedAt: 3000 },
      Array.from({ length: 30 }, (_, index) =>
        makeEntry(index + 1, "pi.user", { content: `row ${index} padding ${"x".repeat(200)}`, timestamp: 1000 + index }),
      ),
    );
    const hits = store.searchHistory("padding", { limit: 50 });
    assert.equal(hits.length, 30);
    assert.equal(new Set(hits.map((h) => `${h.conversationId}:${h.entryId}`)).size, 30);
  } finally {
    store.close();
  }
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

    // L2: listSessions (metadata only, no summary)
    const sessions = store.listSessions();
    assert.equal(sessions.length, 2);
    assert.equal(sessions[0]?.conversationId, "conv-b");
    assert.equal(sessions[1]?.conversationId, "conv-a");
    assert.equal(sessions[1]?.toolCallCount, 1);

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

test("L1 State Memory KV updates values in place and tracks revisions", () => {
  const store = new MemoryHistoryStore(":memory:");
  store.open();
  try {
    const created = store.setState("current_project", "nova memory refactor", { category: "work", now: 1000 });
    assert.equal(created.key, "current_project");
    assert.equal(created.value, "nova memory refactor");
    assert.equal(created.category, "work");
    assert.equal(created.revision, 1);

    // Updating only value preserves category and increments revision
    const updated = store.setState("current_project", "nova desktop release", { now: 2000 });
    assert.equal(updated.value, "nova desktop release");
    assert.equal(updated.category, "work");
    assert.equal(updated.revision, 2);

    store.setState("life.sleep_schedule", "23:30 - 07:30", { category: "life", now: 3000 });
    assert.equal(store.listStates({ category: "life" }).length, 1);
    assert.equal(store.listStates({ prefix: "life." }).length, 1);
    assert.equal(store.getState("life.sleep_schedule")?.value, "23:30 - 07:30");

    assert.equal(store.deleteState("current_project"), true);
    assert.equal(store.getState("current_project"), undefined);
    assert.equal(store.deleteState("current_project"), false);
  } finally {
    store.close();
  }
});

test("L2 searchHistoryAsync rescues fuzzy life-side queries via embeddings", async () => {
  // Deterministic semantic provider mapping related life concepts to close vectors
  const semanticProvider: EmbeddingProvider = {
    id: "test-semantic",
    kind: "semantic",
    dim: 2,
    embed: async (texts) =>
      texts.map((t) => {
        if (/coffee|latte|espresso|咖啡|拿铁/i.test(t)) return [1, 0];
        if (/gym|workout|running|健身|跑步/i.test(t)) return [0, 1];
        return [0.1, 0.1];
      }),
  };

  const store = new MemoryHistoryStore(":memory:", { embeddingProvider: semanticProvider });
  store.open();
  try {
    store.ingestSession(
      { id: "life-1", title: "Daily Chat", createdAt: 1000, updatedAt: 2000 },
      [
        makeEntry(1, "pi.user", { content: "今天下午在楼下喝了一杯冰拿铁，味道不错", timestamp: 1000 }),
        makeEntry(2, "pi.user", { content: "晚上去健身房跑了五公里", timestamp: 2000 }),
      ],
    );

    // Query uses "espresso" (no keyword overlap with "冰拿铁"), rescued by embedding cosine similarity
    const hits = await store.searchHistoryAsync("espresso");
    assert.equal(hits.length, 1);
    assert.equal(hits[0]?.entryId, 1);
    assert.equal(hits[0]?.matchType, "semantic");
    assert.ok((hits[0]?.score ?? 0) >= 0.9);

    // Also verify built-in hash embedding provider works end-to-end
    store.setEmbeddingProvider(createHashEmbeddingProvider());
    const hashHits = await store.searchHistoryAsync("冰拿铁");
    assert.equal(hashHits.length, 1);
    assert.equal(hashHits[0]?.matchType, "keyword");
  } finally {
    store.close();
  }
});
