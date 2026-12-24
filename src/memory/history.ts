import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { EntryRecord } from "@earendil-works/pi-durable";

const MAX_CONTENT_CHARS = 64_000;
const MAX_SUMMARY_CHARS = 220;
const MAX_SQL_ROWS = 100;
const DEFAULT_SQL_ROWS = 50;
const MAX_CELL_CHARS = 4_000;
const SNIPPET_RADIUS = 120;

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
  readonly summary: string;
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
  // Strip leading SQL comments (-- ... and /* ... */) and whitespace.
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

  // Strip a single trailing semicolon.
  cleaned = cleaned.replace(/;\s*$/, "").trim();
  if (cleaned.length === 0) return { ok: false, error: "SQL query is empty." };

  // Reject multiple statements (naive check outside single-quoted string literals).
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
 * L1 + L2 SQLite history store ("The Bitter Lesson for Agent Memory").
 *
 * Stores all raw conversation turns, tool calls, and tool results in a derived
 * SQLite database (`memory-history.sqlite`) with FTS5 full-text search and a
 * read-only SQL query interface. The pi-durable database (`nova.sqlite`) stays
 * untouched as the source of truth; this store syncs incrementally on demand.
 */
export class MemoryHistoryStore {
  private readonly path: string;
  private db: DatabaseSync | undefined;
  private readOnlyDb: DatabaseSync | undefined;
  private syncSource: HistorySyncSource | undefined;
  private pendingSync: Promise<void> | undefined;

  constructor(path: string, syncSource?: HistorySyncSource) {
    this.path = path;
    this.syncSource = syncSource;
  }

  setSyncSource(source: HistorySyncSource): void {
    this.syncSource = source;
  }

  open(): void {
    if (this.db) return;
    if (this.path !== ":memory:") {
      mkdirSync(dirname(this.path), { recursive: true });
    }
    const db = new DatabaseSync(this.path);
    db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS sessions (
        conversation_id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        archived INTEGER NOT NULL DEFAULT 0,
        internal INTEGER NOT NULL DEFAULT 0,
        entry_count INTEGER NOT NULL DEFAULT 0,
        tool_call_count INTEGER NOT NULL DEFAULT 0,
        last_entry_id INTEGER NOT NULL DEFAULT 0,
        summary TEXT NOT NULL DEFAULT ''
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

  /**
   * Incrementally syncs all new or updated sessions from the configured source.
   */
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

  /**
   * Ingests a single session's metadata and raw entries into SQLite.
   * Only appends entries newer than `last_entry_id` for fast incremental updates.
   */
  ingestSession(meta: HistorySessionMeta, entries: readonly EntryRecord[]): void {
    if (!this.db) return;
    const db = this.db;
    const prev = db
      .prepare("SELECT entry_count, tool_call_count, last_entry_id, summary FROM sessions WHERE conversation_id = ?")
      .get(meta.id) as
      | { entry_count: number; tool_call_count: number; last_entry_id: number; summary: string }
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

    let newEntryCount = prev?.entry_count ?? 0;
    let newToolCallCount = prev?.tool_call_count ?? 0;
    let maxEntryId = lastEntryId;
    let summary = prev?.summary ?? "";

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
        insertFts.run(meta.id, item.entryId, item.role, item.toolName ?? "", item.content);
        newEntryCount += 1;
        newToolCallCount += item.toolCallCount;
        if (item.entryId > maxEntryId) maxEntryId = item.entryId;
        if (summary.length === 0 && item.role === "user") {
          summary = truncate(collapse(item.content), MAX_SUMMARY_CHARS);
        }
      }

      db.prepare(
        `INSERT INTO sessions
          (conversation_id, title, created_at, updated_at, archived, internal, entry_count, tool_call_count, last_entry_id, summary)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(conversation_id) DO UPDATE SET
           title = excluded.title,
           updated_at = excluded.updated_at,
           archived = excluded.archived,
           internal = excluded.internal,
           entry_count = excluded.entry_count,
           tool_call_count = excluded.tool_call_count,
           last_entry_id = excluded.last_entry_id,
           summary = CASE WHEN excluded.summary <> '' THEN excluded.summary ELSE sessions.summary END`,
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
        summary,
      );
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  /** L1 directory: list historical sessions newest-first. */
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
      const like = `%${options.query.trim().toLowerCase()}%`;
      clauses.push("(LOWER(title) LIKE ? OR LOWER(summary) LIKE ?)");
      params.push(like, like);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .prepare(
        `SELECT conversation_id, title, created_at, updated_at, archived, internal, entry_count, tool_call_count, summary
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
      summary: string;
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
      summary: row.summary,
    }));
  }

  /** L2 full-text search across all raw messages, tool calls, and tool results. */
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

    // Fallback to case-insensitive LIKE for CJK substrings, punctuation/flags, or empty FTS hits.
    if (rows.length === 0) {
      const terms = trimmed
        .toLowerCase()
        .split(/\s+/)
        .map((t) => t.replace(/^"|"$/g, "").trim())
        .filter((t) => t.length > 0);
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
    }));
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
        `SELECT conversation_id, title, created_at, updated_at, archived, internal, entry_count, tool_call_count, summary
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
          summary: string;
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
              summary: sessionRow.summary,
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

  /** L2 read-only SQL query against `sessions`, `entries`, and `entries_fts`. */
  querySql(rawSql: string, options: { readonly limit?: number } = {}): HistorySqlResult {
    if (!this.db) throw new Error("History store is not open.");
    const validation = validateReadOnlySql(rawSql);
    if (!validation.ok) throw new Error(validation.error);

    const maxRows = Math.min(MAX_SQL_ROWS, Math.max(1, options.limit ?? DEFAULT_SQL_ROWS));
    const handle = this.readOnlyDb ?? this.db;
    const isMemory = this.readOnlyDb === undefined;

    if (isMemory) handle.exec("PRAGMA query_only = ON");
    try {
      const stmt = handle.prepare(validation.sql);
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
