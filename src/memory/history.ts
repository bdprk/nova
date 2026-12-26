import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { EntryRecord } from "@earendil-works/pi-durable";
import { cosineSimilarity, type EmbeddingProvider } from "./embeddings.ts";

const MAX_CONTENT_CHARS = 64_000;
const MAX_SQL_ROWS = 100;
const DEFAULT_SQL_ROWS = 50;
const MAX_CELL_CHARS = 4_000;
const SNIPPET_RADIUS = 120;
const EMBED_BATCH = 32;
const MAX_EMBED_ENTRIES = 2_000;
const MAX_EMBED_TEXT_CHARS = 2_000;
const MIN_SEMANTIC_SIMILARITY = 0.35;

export type HistoryRole = "user" | "assistant" | "tool_result" | "event";

export type HistorySessionMeta = {
  readonly id: string;
  readonly title: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly archived?: boolean;
  readonly internal?: boolean;
};

export type HistorySyncSource = {
  listSessions(): Promise<readonly HistorySessionMeta[]>;
  readEntries(conversationId: string): Promise<readonly EntryRecord[]>;
};

export type HistorySessionSummary = {
  readonly conversationId: string;
  readonly title: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly archived: boolean;
  readonly internal: boolean;
  readonly entryCount: number;
  readonly toolCallCount: number;
};

export type StateMemoryEntry = {
  readonly key: string;
  readonly value: string;
  readonly category: string;
  readonly updatedAt: number;
  readonly revision: number;
};

export type HistoryEntryRow = {
  readonly conversationId: string;
  readonly entryId: number;
  readonly kind: string;
  readonly role: HistoryRole;
  readonly toolName?: string;
  readonly isError: boolean;
  readonly content: string;
  readonly createdAt: number;
};

export type HistorySearchHit = {
  readonly conversationId: string;
  readonly sessionTitle: string;
  readonly entryId: number;
  readonly role: HistoryRole;
  readonly toolName?: string;
  readonly isError: boolean;
  readonly createdAt: number;
  readonly snippet: string;
  readonly matchType: "keyword" | "semantic";
  readonly score?: number;
};

export type HistorySqlResult = {
  readonly columns: string[];
  readonly rows: Record<string, unknown>[];
  readonly truncated: boolean;
};

type UnknownRecord = Record<string, unknown>;

function asRecord(value: unknown): UnknownRecord | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  return value as UnknownRecord;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function truncate(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

function collapse(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function toBlob(vector: readonly number[]): Uint8Array {
  return new Uint8Array(Float32Array.from(vector).buffer);
}

function fromBlob(blob: Uint8Array): Float32Array {
  const copy = new Uint8Array(blob.byteLength);
  copy.set(blob);
  return new Float32Array(copy.buffer);
}

function extractContentParts(content: unknown): {
  texts: string[];
  toolCalls: Array<{ name: string; args: string }>;
} {
  const texts: string[] = [];
  const toolCalls: Array<{ name: string; args: string }> = [];

  if (typeof content === "string") {
    if (content.trim().length > 0) texts.push(content);
    return { texts, toolCalls };
  }
  if (!Array.isArray(content)) return { texts, toolCalls };

  for (const part of content) {
    if (typeof part === "string") {
      if (part.trim().length > 0) texts.push(part);
      continue;
    }
    const block = asRecord(part);
    if (!block) continue;
    if (block.type === "text" && typeof block.text === "string" && block.text.trim().length > 0) {
      texts.push(block.text);
    } else if (block.type === "toolCall" && typeof block.name === "string") {
      const rawArgs = block.arguments ?? block.input;
      let argsStr = "";
      if (typeof rawArgs === "string") {
        argsStr = rawArgs;
      } else if (rawArgs !== undefined) {
        try {
          argsStr = JSON.stringify(rawArgs);
        } catch {
          argsStr = String(rawArgs);
        }
      }
      toolCalls.push({ name: block.name, args: argsStr });
    }
  }
  return { texts, toolCalls };
}

export type ExtractedHistoryEntry = {
  readonly entryId: number;
  readonly kind: string;
  readonly role: HistoryRole;
  readonly toolName?: string;
  readonly isError: boolean;
  readonly content: string;
  readonly createdAt: number;
  readonly toolCallCount: number;
};

/**
 * Converts a raw pi-durable EntryRecord into a searchable L2 history row.
 * Preserves full user messages, assistant replies, tool calls (name + args),
 * and tool results without upfront summarization.
 */
export function extractHistoryEntry(
  entry: EntryRecord,
  fallbackTimestamp = 0,
): ExtractedHistoryEntry | undefined {
  const record = asRecord(entry);
  if (!record) return undefined;
  const kind = typeof record.kind === "string" ? record.kind : "unknown";
  if (kind === "pi.system") return undefined;

  const entryId = finiteNumber(record.id);
  if (entryId === undefined) return undefined;

  const model = Array.isArray(record.model) ? asRecord(record.model[0]) : undefined;
  const data = asRecord(record.data);
  const createdAt =
    finiteNumber(model?.timestamp) ??
    finiteNumber(data?.createdAt) ??
    finiteNumber(data?.firedAt) ??
    finiteNumber(data?.runAt) ??
    fallbackTimestamp;

  if (kind === "pi.user") {
    const { texts } = extractContentParts(model?.content);
    const content = truncate(texts.join("\n").trim(), MAX_CONTENT_CHARS);
    if (content.length === 0) return undefined;
    return { entryId, kind, role: "user", isError: false, content, createdAt, toolCallCount: 0 };
  }

  if (kind === "pi.assistant") {
    const { texts, toolCalls } = extractContentParts(model?.content);
    const parts: string[] = [...texts];
    for (const call of toolCalls) {
      parts.push(call.args.length > 0 ? `[tool_call: ${call.name}] ${call.args}` : `[tool_call: ${call.name}]`);
    }
    const content = truncate(parts.join("\n").trim(), MAX_CONTENT_CHARS);
    if (content.length === 0) return undefined;
    const toolNames = [...new Set(toolCalls.map((c) => c.name))];
    return {
      entryId,
      kind,
      role: "assistant",
      ...(toolNames.length > 0 ? { toolName: toolNames.join(",") } : {}),
      isError: false,
      content,
      createdAt,
      toolCallCount: toolCalls.length,
    };
  }

  if (kind === "pi.tool-result") {
    const { texts } = extractContentParts(model?.content);
    const toolName =
      typeof model?.toolName === "string" && model.toolName.trim().length > 0 ? model.toolName.trim() : "tool";
    const isError = model?.isError === true;
    const content = truncate(texts.join("\n").trim(), MAX_CONTENT_CHARS);
    if (content.length === 0 && !isError) return undefined;
    return {
      entryId,
      kind,
      role: "tool_result",
      toolName,
      isError,
      content: content.length > 0 ? content : "(empty tool result)",
      createdAt,
      toolCallCount: 0,
    };
  }

  if (data !== undefined) {
    try {
      const serialized = truncate(JSON.stringify(data), MAX_CONTENT_CHARS);
      if (serialized.length > 2) {
        return { entryId, kind, role: "event", isError: false, content: serialized, createdAt, toolCallCount: 0 };
      }
    } catch {
      // Ignore unserializable event data.
    }
  }
  return undefined;
}

function makeSnippet(content: string, query: string): string {
  const flat = collapse(content);
  if (flat.length <= SNIPPET_RADIUS * 2) return flat;
  const lower = flat.toLowerCase();
  const terms = query
    .toLowerCase()
    .split(/\s+/)
    .map((t) => t.replace(/^"|"$/g, "").trim())
    .filter((t) => t.length > 0);
  let matchAt = -1;
  for (const term of terms) {
    const idx = lower.indexOf(term);
    if (idx >= 0 && (matchAt < 0 || idx < matchAt)) matchAt = idx;
  }
  if (matchAt < 0) return `${flat.slice(0, SNIPPET_RADIUS * 2)}…`;
  const start = Math.max(0, matchAt - SNIPPET_RADIUS);
  const end = Math.min(flat.length, matchAt + SNIPPET_RADIUS);
  return `${start > 0 ? "…" : ""}${flat.slice(start, end)}${end < flat.length ? "…" : ""}`;
}

function buildFtsQuery(raw: string): string | undefined {
  const tokens = raw
    .trim()
    .match(/"[^"]+"|[a-zA-Z0-9_]+/g)
    ?.map((token) => {
      if (token.startsWith('"') && token.endsWith('"')) return token;
      return `"${token.replace(/"/g, '""')}"`;
    });
  if (!tokens || tokens.length === 0) return undefined;
  return tokens.join(" AND ");
}

function hasCjk(text: string): boolean {
  return /[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(text);
}

/**
 * Validates that a SQL query is strictly a single read-only SELECT/WITH/EXPLAIN statement.
 */
export function validateReadOnlySql(rawSql: string): { ok: true; sql: string } | { ok: false; error: string } {
  let cleaned = rawSql.trim();
  while (true) {
    if (cleaned.startsWith("--")) {
      const nl = cleaned.indexOf("\n");
      cleaned = nl >= 0 ? cleaned.slice(nl + 1).trimStart() : "";
      continue;
    }
    if (cleaned.startsWith("/*")) {
      const end = cleaned.indexOf("*/");
      if (end < 0) return { ok: false, error: "Unterminated SQL block comment." };
      cleaned = cleaned.slice(end + 2).trimStart();
      continue;
    }
    break;
  }

  cleaned = cleaned.replace(/;\s*$/, "").trim();
  if (cleaned.length === 0) return { ok: false, error: "SQL query is empty." };

  const withoutStrings = cleaned.replace(/'(?:''|[^'])*'/g, "''");
  if (withoutStrings.includes(";")) {
    return { ok: false, error: "Only a single SQL statement is allowed." };
  }

  const firstWord = withoutStrings.match(/^([a-zA-Z]+)/)?.[1]?.toUpperCase();
  if (firstWord !== "SELECT" && firstWord !== "WITH" && firstWord !== "EXPLAIN") {
    return { ok: false, error: "Only read-only SELECT, WITH, or EXPLAIN queries are allowed." };
  }

  const forbidden = /\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|REPLACE|ATTACH|DETACH|PRAGMA|VACUUM|REINDEX)\b/i;
  if (forbidden.test(withoutStrings)) {
    return { ok: false, error: "Write or schema-modifying SQL statements are not allowed." };
  }

  return { ok: true, sql: cleaned };
}

/**
 * L1 State Memory (KV) + L2 Raw SQLite History Store.
 *
 * - L1 (`state_memory`): Mutable key-value state where keys stay stable and only
 *   values update (e.g. current project, schedule, location, active habits).
 * - L2 (`sessions`, `entries`, `entries_fts`, `entry_vectors`): Full raw conversation
 *   turns, tool calls, and tool results synced incrementally from pi-durable,
 *   searchable via FTS5/LIKE, optional embedding cosine similarity, and read-only SQL.
 */
export class MemoryHistoryStore {
  private readonly path: string;
  private db: DatabaseSync | undefined;
  private readOnlyDb: DatabaseSync | undefined;
  private syncSource: HistorySyncSource | undefined;
  private embeddingProvider: EmbeddingProvider | undefined;
  private pendingSync: Promise<void> | undefined;

  constructor(
    path: string,
    options?: {
      readonly syncSource?: HistorySyncSource;
      readonly embeddingProvider?: EmbeddingProvider;
    },
  ) {
    this.path = path;
    this.syncSource = options?.syncSource;
    this.embeddingProvider = options?.embeddingProvider;
  }

  setSyncSource(source: HistorySyncSource): void {
    this.syncSource = source;
  }

  setEmbeddingProvider(provider: EmbeddingProvider | undefined): void {
    this.embeddingProvider = provider;
  }

  open(): void {
    if (this.db) return;
    if (this.path !== ":memory:") {
      mkdirSync(dirname(this.path), { recursive: true });
    }
    const db = new DatabaseSync(this.path);
    db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS state_memory (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        category TEXT NOT NULL DEFAULT 'general',
        updated_at INTEGER NOT NULL,
        revision INTEGER NOT NULL DEFAULT 1
      );
      CREATE INDEX IF NOT EXISTS idx_state_memory_category ON state_memory(category);
      CREATE TABLE IF NOT EXISTS sessions (
        conversation_id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        archived INTEGER NOT NULL DEFAULT 0,
        internal INTEGER NOT NULL DEFAULT 0,
        entry_count INTEGER NOT NULL DEFAULT 0,
        tool_call_count INTEGER NOT NULL DEFAULT 0,
        last_entry_id INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS entries (
        conversation_id TEXT NOT NULL,
        entry_id INTEGER NOT NULL,
        kind TEXT NOT NULL,
        role TEXT NOT NULL,
        tool_name TEXT,
        is_error INTEGER NOT NULL DEFAULT 0,
        content TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (conversation_id, entry_id)
      );
      CREATE INDEX IF NOT EXISTS idx_entries_conv_id ON entries(conversation_id, entry_id);
      CREATE INDEX IF NOT EXISTS idx_entries_role ON entries(role);
      CREATE INDEX IF NOT EXISTS idx_entries_tool ON entries(tool_name);
      CREATE INDEX IF NOT EXISTS idx_entries_created ON entries(created_at);
      CREATE VIRTUAL TABLE IF NOT EXISTS entries_fts USING fts5(
        conversation_id UNINDEXED,
        entry_id UNINDEXED,
        role,
        tool_name,
        content,
        tokenize='unicode61'
      );
      CREATE TABLE IF NOT EXISTS entry_vectors (
        conversation_id TEXT NOT NULL,
        entry_id INTEGER NOT NULL,
        provider TEXT NOT NULL,
        dim INTEGER NOT NULL,
        vector BLOB NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (conversation_id, entry_id)
      );
    `);
    this.db = db;
    if (this.path !== ":memory:") {
      this.readOnlyDb = new DatabaseSync(this.path, { readOnly: true });
    }
  }

  close(): void {
    try {
      this.readOnlyDb?.close();
    } catch {
      // ignore
    }
    try {
      this.db?.close();
    } catch {
      // ignore
    }
    this.readOnlyDb = undefined;
    this.db = undefined;
  }

  get enabled(): boolean {
    return this.db !== undefined;
  }

  // --- L1: State Memory (KV) ---

  getState(key: string): StateMemoryEntry | undefined {
    if (!this.db) return undefined;
    const normalizedKey = key.trim();
    if (normalizedKey.length === 0) return undefined;
    const row = this.db
      .prepare("SELECT key, value, category, updated_at, revision FROM state_memory WHERE key = ?")
      .get(normalizedKey) as
      | { key: string; value: string; category: string; updated_at: number; revision: number }
      | undefined;
    if (!row) return undefined;
    return {
      key: row.key,
      value: row.value,
      category: row.category,
      updatedAt: row.updated_at,
      revision: row.revision,
    };
  }

  listStates(
    options: { readonly category?: string; readonly prefix?: string; readonly limit?: number } = {},
  ): StateMemoryEntry[] {
    if (!this.db) return [];
    const limit = Math.min(100, Math.max(1, options.limit ?? 50));
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (options.category && options.category.trim().length > 0) {
      clauses.push("category = ?");
      params.push(options.category.trim());
    }
    if (options.prefix && options.prefix.trim().length > 0) {
      clauses.push("key LIKE ?");
      params.push(`${options.prefix.trim()}%`);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .prepare(
        `SELECT key, value, category, updated_at, revision
         FROM state_memory
         ${where}
         ORDER BY updated_at DESC, key ASC
         LIMIT ?`,
      )
      .all(...params, limit) as Array<{
      key: string;
      value: string;
      category: string;
      updated_at: number;
      revision: number;
    }>;

    return rows.map((row) => ({
      key: row.key,
      value: row.value,
      category: row.category,
      updatedAt: row.updated_at,
      revision: row.revision,
    }));
  }

  setState(
    key: string,
    value: string,
    options: { readonly category?: string; readonly now?: number } = {},
  ): StateMemoryEntry {
    if (!this.db) throw new Error("History store is not open.");
    const normalizedKey = key.trim();
    if (normalizedKey.length === 0) throw new Error("State key cannot be empty.");
    const normalizedValue = value.trim();
    const category = options.category?.trim() || "general";
    const now = options.now ?? Date.now();

    this.db
      .prepare(
        `INSERT INTO state_memory (key, value, category, updated_at, revision)
         VALUES (?, ?, ?, ?, 1)
         ON CONFLICT(key) DO UPDATE SET
           value = excluded.value,
           category = CASE WHEN excluded.category <> 'general' THEN excluded.category ELSE state_memory.category END,
           updated_at = excluded.updated_at,
           revision = state_memory.revision + 1`,
      )
      .run(normalizedKey, normalizedValue, category, now);

    return this.getState(normalizedKey)!;
  }

  deleteState(key: string): boolean {
    if (!this.db) return false;
    const result = this.db.prepare("DELETE FROM state_memory WHERE key = ?").run(key.trim());
    return Number(result.changes) > 0;
  }

  // --- L2: Raw History Sync & Retrieval ---

  async sync(): Promise<void> {
    if (!this.db || !this.syncSource) return;
    if (this.pendingSync) return this.pendingSync;
    const source = this.syncSource;
    this.pendingSync = (async () => {
      const sessions = await source.listSessions();
      const existingRows = this.db!.prepare(
        "SELECT conversation_id, updated_at, entry_count, last_entry_id FROM sessions",
      ).all() as Array<{
        conversation_id: string;
        updated_at: number;
        entry_count: number;
        last_entry_id: number;
      }>;
      const existing = new Map(existingRows.map((row) => [row.conversation_id, row]));

      for (const meta of sessions) {
        const prev = existing.get(meta.id);
        const needsEntrySync = !prev || meta.updatedAt > prev.updated_at || prev.entry_count === 0;
        if (!needsEntrySync) {
          this.db!.prepare(
            "UPDATE sessions SET title = ?, archived = ?, internal = ? WHERE conversation_id = ?",
          ).run(meta.title, meta.archived ? 1 : 0, meta.internal ? 1 : 0, meta.id);
          continue;
        }
        const entries = await source.readEntries(meta.id);
        this.ingestSession(meta, entries);
      }
    })().finally(() => {
      this.pendingSync = undefined;
    });
    return this.pendingSync;
  }

  ingestSession(meta: HistorySessionMeta, entries: readonly EntryRecord[]): void {
    if (!this.db) return;
    const db = this.db;
    const prev = db
      .prepare("SELECT entry_count, tool_call_count, last_entry_id FROM sessions WHERE conversation_id = ?")
      .get(meta.id) as
      | { entry_count: number; tool_call_count: number; last_entry_id: number }
      | undefined;

    const lastEntryId = prev?.last_entry_id ?? 0;
    const extracted: ExtractedHistoryEntry[] = [];
    for (const raw of entries) {
      const item = extractHistoryEntry(raw, meta.updatedAt || meta.createdAt);
      if (item && item.entryId > lastEntryId) {
        extracted.push(item);
      }
    }
    extracted.sort((a, b) => a.entryId - b.entryId);

    const insertEntry = db.prepare(
      `INSERT OR REPLACE INTO entries
        (conversation_id, entry_id, kind, role, tool_name, is_error, content, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertFts = db.prepare(
      `INSERT INTO entries_fts (conversation_id, entry_id, role, tool_name, content)
       VALUES (?, ?, ?, ?, ?)`,
    );
    // FTS5 has no primary key of its own; clearing any stale row first keeps
    // re-ingest idempotent so a retried or concurrent sync cannot duplicate
    // search hits for the same entry.
    const deleteFts = db.prepare("DELETE FROM entries_fts WHERE conversation_id = ? AND entry_id = ?");

    let newEntryCount = prev?.entry_count ?? 0;
    let newToolCallCount = prev?.tool_call_count ?? 0;
    let maxEntryId = lastEntryId;

    db.exec("BEGIN");
    try {
      for (const item of extracted) {
        insertEntry.run(
          meta.id,
          item.entryId,
          item.kind,
          item.role,
          item.toolName ?? null,
          item.isError ? 1 : 0,
          item.content,
          item.createdAt,
        );
        deleteFts.run(meta.id, item.entryId);
        insertFts.run(meta.id, item.entryId, item.role, item.toolName ?? "", item.content);
        newEntryCount += 1;
        newToolCallCount += item.toolCallCount;
        if (item.entryId > maxEntryId) maxEntryId = item.entryId;
      }

      db.prepare(
        `INSERT INTO sessions
          (conversation_id, title, created_at, updated_at, archived, internal, entry_count, tool_call_count, last_entry_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(conversation_id) DO UPDATE SET
           title = excluded.title,
           updated_at = excluded.updated_at,
           archived = excluded.archived,
           internal = excluded.internal,
           entry_count = excluded.entry_count,
           tool_call_count = excluded.tool_call_count,
           last_entry_id = excluded.last_entry_id`,
      ).run(
        meta.id,
        meta.title,
        meta.createdAt,
        meta.updatedAt,
        meta.archived ? 1 : 0,
        meta.internal ? 1 : 0,
        newEntryCount,
        newToolCallCount,
        maxEntryId,
      );
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Lightweight session list (metadata only, no lossy summaries). */
  listSessions(
    options: {
      readonly limit?: number;
      readonly offset?: number;
      readonly includeArchived?: boolean;
      readonly includeInternal?: boolean;
      readonly query?: string;
    } = {},
  ): HistorySessionSummary[] {
    if (!this.db) return [];
    const limit = Math.min(50, Math.max(1, options.limit ?? 20));
    const offset = Math.max(0, options.offset ?? 0);
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (!options.includeArchived) clauses.push("archived = 0");
    if (!options.includeInternal) clauses.push("internal = 0");
    if (options.query && options.query.trim().length > 0) {
      clauses.push("LOWER(title) LIKE ?");
      params.push(`%${options.query.trim().toLowerCase()}%`);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .prepare(
        `SELECT conversation_id, title, created_at, updated_at, archived, internal, entry_count, tool_call_count
         FROM sessions
         ${where}
         ORDER BY updated_at DESC
         LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as Array<{
      conversation_id: string;
      title: string;
      created_at: number;
      updated_at: number;
      archived: number;
      internal: number;
      entry_count: number;
      tool_call_count: number;
    }>;

    return rows.map((row) => ({
      conversationId: row.conversation_id,
      title: row.title,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      archived: row.archived === 1,
      internal: row.internal === 1,
      entryCount: row.entry_count,
      toolCallCount: row.tool_call_count,
    }));
  }

  /** Syncs embeddings for recent L2 raw entries when an EmbeddingProvider is configured. */
  async syncEmbeddings(): Promise<void> {
    const provider = this.embeddingProvider;
    if (!this.db || !provider) return;
    const db = this.db;

    db.prepare("DELETE FROM entry_vectors WHERE provider <> ? OR dim <> ?").run(provider.id, provider.dim);

    const missing = db
      .prepare(
        `SELECT e.conversation_id, e.entry_id, e.content
         FROM entries e
         LEFT JOIN entry_vectors v
           ON v.conversation_id = e.conversation_id AND v.entry_id = e.entry_id
         WHERE v.conversation_id IS NULL
         ORDER BY e.created_at DESC, e.entry_id DESC
         LIMIT ?`,
      )
      .all(MAX_EMBED_ENTRIES) as Array<{ conversation_id: string; entry_id: number; content: string }>;

    if (missing.length === 0) return;

    const upsert = db.prepare(
      `INSERT OR REPLACE INTO entry_vectors (conversation_id, entry_id, provider, dim, vector, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );

    const now = Date.now();
    for (let i = 0; i < missing.length; i += EMBED_BATCH) {
      const batch = missing.slice(i, i + EMBED_BATCH);
      const texts = batch.map((row) => row.content.slice(0, MAX_EMBED_TEXT_CHARS));
      let vectors: readonly (readonly number[])[] | undefined;
      try {
        vectors = await provider.embed(texts);
      } catch {
        return;
      }
      if (!vectors) return;
      db.exec("BEGIN");
      try {
        for (let j = 0; j < batch.length; j++) {
          const vec = vectors[j];
          if (!vec || vec.length !== provider.dim) continue;
          upsert.run(batch[j]!.conversation_id, batch[j]!.entry_id, provider.id, provider.dim, toBlob(vec), now);
        }
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    }
  }

  /** Synchronous keyword/FTS5 search across raw L2 entries. */
  searchHistory(
    query: string,
    options: {
      readonly limit?: number;
      readonly conversationId?: string;
      readonly role?: HistoryRole;
      readonly toolName?: string;
    } = {},
  ): HistorySearchHit[] {
    if (!this.db) return [];
    const trimmed = query.trim();
    if (trimmed.length === 0) return [];
    const limit = Math.min(50, Math.max(1, options.limit ?? 10));

    const extraClauses: string[] = [];
    const extraParams: Array<string | number> = [];
    if (options.conversationId) {
      extraClauses.push("e.conversation_id = ?");
      extraParams.push(options.conversationId);
    }
    if (options.role) {
      extraClauses.push("e.role = ?");
      extraParams.push(options.role);
    }
    if (options.toolName) {
      extraClauses.push("LOWER(COALESCE(e.tool_name, '')) LIKE ?");
      extraParams.push(`%${options.toolName.toLowerCase()}%`);
    }
    const extraWhere = extraClauses.length > 0 ? `AND ${extraClauses.join(" AND ")}` : "";

    type RawHit = {
      conversation_id: string;
      title: string | null;
      entry_id: number;
      role: HistoryRole;
      tool_name: string | null;
      is_error: number;
      content: string;
      created_at: number;
    };

    let rows: RawHit[] = [];
    const ftsQuery = !hasCjk(trimmed) ? buildFtsQuery(trimmed) : undefined;
    if (ftsQuery) {
      try {
        rows = this.db
          .prepare(
            `SELECT e.conversation_id, s.title, e.entry_id, e.role, e.tool_name, e.is_error, e.content, e.created_at
             FROM entries_fts f
             JOIN entries e ON e.conversation_id = f.conversation_id AND e.entry_id = f.entry_id
             LEFT JOIN sessions s ON s.conversation_id = e.conversation_id
             WHERE entries_fts MATCH ? ${extraWhere}
             ORDER BY bm25(entries_fts), e.created_at DESC
             LIMIT ?`,
          )
          .all(ftsQuery, ...extraParams, limit) as RawHit[];
      } catch {
        rows = [];
      }
    }

    if (rows.length === 0) {
      const terms = trimmed
        .toLowerCase()
        .split(/\s+/)
        .map((t) => t.replace(/^"|"$/g, "").trim())
        .filter((t) => t.length > 0);
      // A query made only of quotes/punctuation leaves no LIKE term; building
      // the fallback SQL from an empty clause list would be a syntax error.
      if (terms.length === 0) return [];
      const likeClauses = terms.map(() => "(LOWER(e.content) LIKE ? OR LOWER(COALESCE(e.tool_name, '')) LIKE ?)");
      const likeParams: Array<string | number> = [];
      for (const term of terms) {
        const pattern = `%${term}%`;
        likeParams.push(pattern, pattern);
      }
      rows = this.db
        .prepare(
          `SELECT e.conversation_id, s.title, e.entry_id, e.role, e.tool_name, e.is_error, e.content, e.created_at
           FROM entries e
           LEFT JOIN sessions s ON s.conversation_id = e.conversation_id
           WHERE ${likeClauses.join(" AND ")} ${extraWhere}
           ORDER BY e.created_at DESC, e.entry_id DESC
           LIMIT ?`,
        )
        .all(...likeParams, ...extraParams, limit) as RawHit[];
    }

    return rows.map((row) => ({
      conversationId: row.conversation_id,
      sessionTitle: row.title ?? row.conversation_id,
      entryId: row.entry_id,
      role: row.role,
      ...(row.tool_name ? { toolName: row.tool_name } : {}),
      isError: row.is_error === 1,
      createdAt: row.created_at,
      snippet: makeSnippet(row.content, trimmed),
      matchType: "keyword",
    }));
  }

  /**
   * Hybrid L2 search: exact FTS5/LIKE keyword hits first, then embedding cosine
   * similarity rescue for fuzzy / life-side / paraphrased queries.
   */
  async searchHistoryAsync(
    query: string,
    options: {
      readonly limit?: number;
      readonly conversationId?: string;
      readonly role?: HistoryRole;
      readonly toolName?: string;
    } = {},
  ): Promise<HistorySearchHit[]> {
    const limit = Math.min(50, Math.max(1, options.limit ?? 10));
    const keywordHits = this.searchHistory(query, options);
    const provider = this.embeddingProvider;
    if (!this.db || !provider || keywordHits.length >= limit) {
      return keywordHits;
    }

    const trimmed = query.trim();
    if (trimmed.length === 0) return keywordHits;

    await this.syncEmbeddings();

    let queryVector: readonly number[] | undefined;
    try {
      const embedded = await provider.embed([trimmed.slice(0, MAX_EMBED_TEXT_CHARS)]);
      queryVector = embedded?.[0];
    } catch {
      return keywordHits;
    }
    if (!queryVector || queryVector.length !== provider.dim) return keywordHits;

    const extraClauses: string[] = ["v.provider = ?", "v.dim = ?"];
    const extraParams: Array<string | number> = [provider.id, provider.dim];
    if (options.conversationId) {
      extraClauses.push("e.conversation_id = ?");
      extraParams.push(options.conversationId);
    }
    if (options.role) {
      extraClauses.push("e.role = ?");
      extraParams.push(options.role);
    }
    if (options.toolName) {
      extraClauses.push("LOWER(COALESCE(e.tool_name, '')) LIKE ?");
      extraParams.push(`%${options.toolName.toLowerCase()}%`);
    }

    const candidates = this.db
      .prepare(
        `SELECT e.conversation_id, s.title, e.entry_id, e.role, e.tool_name, e.is_error, e.content, e.created_at, v.vector
         FROM entry_vectors v
         JOIN entries e ON e.conversation_id = v.conversation_id AND e.entry_id = v.entry_id
         LEFT JOIN sessions s ON s.conversation_id = e.conversation_id
         WHERE ${extraClauses.join(" AND ")}`,
      )
      .all(...extraParams) as Array<{
      conversation_id: string;
      title: string | null;
      entry_id: number;
      role: HistoryRole;
      tool_name: string | null;
      is_error: number;
      content: string;
      created_at: number;
      vector: Uint8Array;
    }>;

    const seen = new Set(keywordHits.map((h) => `${h.conversationId}:${h.entryId}`));
    const semanticScored: Array<{ hit: HistorySearchHit; score: number }> = [];

    for (const row of candidates) {
      const key = `${row.conversation_id}:${row.entry_id}`;
      if (seen.has(key)) continue;
      const sim = cosineSimilarity(queryVector, fromBlob(row.vector));
      if (sim < MIN_SEMANTIC_SIMILARITY) continue;
      semanticScored.push({
        score: sim,
        hit: {
          conversationId: row.conversation_id,
          sessionTitle: row.title ?? row.conversation_id,
          entryId: row.entry_id,
          role: row.role,
          ...(row.tool_name ? { toolName: row.tool_name } : {}),
          isError: row.is_error === 1,
          createdAt: row.created_at,
          snippet: makeSnippet(row.content, trimmed),
          matchType: "semantic",
          score: Number(sim.toFixed(3)),
        },
      });
    }

    semanticScored.sort((a, b) => b.score - a.score || b.hit.createdAt - a.hit.createdAt);
    const remaining = limit - keywordHits.length;
    return [...keywordHits, ...semanticScored.slice(0, remaining).map((s) => s.hit)];
  }

  /** L2 raw session reader: read raw entries from a specific conversation. */
  readSession(
    conversationId: string,
    options: {
      readonly aroundEntryId?: number;
      readonly afterEntryId?: number;
      readonly beforeEntryId?: number;
      readonly limit?: number;
    } = {},
  ): { session?: HistorySessionSummary; entries: HistoryEntryRow[] } {
    if (!this.db) return { entries: [] };
    const limit = Math.min(100, Math.max(1, options.limit ?? 20));
    const sessionRow = this.db
      .prepare(
        `SELECT conversation_id, title, created_at, updated_at, archived, internal, entry_count, tool_call_count
         FROM sessions WHERE conversation_id = ?`,
      )
      .get(conversationId) as
      | {
          conversation_id: string;
          title: string;
          created_at: number;
          updated_at: number;
          archived: number;
          internal: number;
          entry_count: number;
          tool_call_count: number;
        }
      | undefined;

    type RawEntry = {
      conversation_id: string;
      entry_id: number;
      kind: string;
      role: HistoryRole;
      tool_name: string | null;
      is_error: number;
      content: string;
      created_at: number;
    };

    let rows: RawEntry[];
    if (options.aroundEntryId !== undefined) {
      const half = Math.max(1, Math.floor(limit / 2));
      const before = this.db
        .prepare(
          `SELECT conversation_id, entry_id, kind, role, tool_name, is_error, content, created_at
           FROM entries
           WHERE conversation_id = ? AND entry_id <= ?
           ORDER BY entry_id DESC
           LIMIT ?`,
        )
        .all(conversationId, options.aroundEntryId, half + 1) as RawEntry[];
      const after = this.db
        .prepare(
          `SELECT conversation_id, entry_id, kind, role, tool_name, is_error, content, created_at
           FROM entries
           WHERE conversation_id = ? AND entry_id > ?
           ORDER BY entry_id ASC
           LIMIT ?`,
        )
        .all(conversationId, options.aroundEntryId, half) as RawEntry[];
      rows = [...before.reverse(), ...after];
    } else if (options.afterEntryId !== undefined) {
      rows = this.db
        .prepare(
          `SELECT conversation_id, entry_id, kind, role, tool_name, is_error, content, created_at
           FROM entries
           WHERE conversation_id = ? AND entry_id > ?
           ORDER BY entry_id ASC
           LIMIT ?`,
        )
        .all(conversationId, options.afterEntryId, limit) as RawEntry[];
    } else if (options.beforeEntryId !== undefined) {
      const desc = this.db
        .prepare(
          `SELECT conversation_id, entry_id, kind, role, tool_name, is_error, content, created_at
           FROM entries
           WHERE conversation_id = ? AND entry_id < ?
           ORDER BY entry_id DESC
           LIMIT ?`,
        )
        .all(conversationId, options.beforeEntryId, limit) as RawEntry[];
      rows = desc.reverse();
    } else {
      rows = this.db
        .prepare(
          `SELECT conversation_id, entry_id, kind, role, tool_name, is_error, content, created_at
           FROM entries
           WHERE conversation_id = ?
           ORDER BY entry_id ASC
           LIMIT ?`,
        )
        .all(conversationId, limit) as RawEntry[];
    }

    return {
      ...(sessionRow
        ? {
            session: {
              conversationId: sessionRow.conversation_id,
              title: sessionRow.title,
              createdAt: sessionRow.created_at,
              updatedAt: sessionRow.updated_at,
              archived: sessionRow.archived === 1,
              internal: sessionRow.internal === 1,
              entryCount: sessionRow.entry_count,
              toolCallCount: sessionRow.tool_call_count,
            },
          }
        : {}),
      entries: rows.map((row) => ({
        conversationId: row.conversation_id,
        entryId: row.entry_id,
        kind: row.kind,
        role: row.role,
        ...(row.tool_name ? { toolName: row.tool_name } : {}),
        isError: row.is_error === 1,
        content: row.content,
        createdAt: row.created_at,
      })),
    };
  }

  /** L2 read-only SQL query against `state_memory`, `sessions`, `entries`, and `entries_fts`. */
  querySql(rawSql: string, options: { readonly limit?: number } = {}): HistorySqlResult {
    if (!this.db) throw new Error("History store is not open.");
    const validation = validateReadOnlySql(rawSql);
    if (!validation.ok) throw new Error(validation.error);

    const maxRows = Math.min(MAX_SQL_ROWS, Math.max(1, options.limit ?? DEFAULT_SQL_ROWS));
    const handle = this.readOnlyDb ?? this.db;
    const isMemory = this.readOnlyDb === undefined;

    // Enforce the row cap inside SQLite: a runaway query such as
    // `SELECT content FROM entries` must not materialize the whole table in
    // memory before the slice below discards almost all of it.
    const firstWord = validation.sql.match(/^([a-zA-Z]+)/)?.[1]?.toUpperCase();
    const boundedSql =
      firstWord === "SELECT" || firstWord === "WITH"
        ? `SELECT * FROM (${validation.sql}) LIMIT ${maxRows + 1}`
        : validation.sql;

    if (isMemory) handle.exec("PRAGMA query_only = ON");
    try {
      const stmt = handle.prepare(boundedSql);
      const rawRows = stmt.all() as Array<Record<string, unknown>>;
      const truncated = rawRows.length > maxRows;
      const sliced = rawRows.slice(0, maxRows);
      const columns = sliced.length > 0 ? Object.keys(sliced[0]!) : [];
      const rows = sliced.map((row) => {
        const clean: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(row)) {
          clean[key] = typeof value === "string" && value.length > MAX_CELL_CHARS
            ? truncate(value, MAX_CELL_CHARS)
            : value;
        }
        return clean;
      });
      return { columns, rows, truncated };
    } finally {
      if (isMemory) handle.exec("PRAGMA query_only = OFF");
    }
  }
}
