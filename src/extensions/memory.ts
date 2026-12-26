import { randomUUID } from "node:crypto";
import { defineExtension, defineTool, section } from "@earendil-works/pi-durable";
import { bool, arr, int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { MemoryDoc } from "../docs.ts";
import type { HistoryRole, MemoryHistoryStore } from "../memory/history.ts";
import {
  applySupersede,
  clampConfidence,
  formatMemoryItem,
  normalizeMemoryText,
  shouldAutoAccept,
} from "../memory/service.ts";
import type { MemorySearch } from "../memory/search.ts";
import type { MemoryItem, MemoryKind, MemoryScope } from "../memory/types.ts";
import {
  isValidMemlogEventId,
  memlogRoleFor,
  memlogSessionFor,
  memlogWeightFor,
  type MemlogBackend,
} from "../memory/memlog.ts";
import { resolveMemoryViewer, resolveWriteScope } from "../memory/viewer.ts";

const MAX_ITEMS = 2_000;
const SECTION_ITEMS = 30;
const KINDS = ["fact", "preference", "person", "project", "decision", "procedure", "event"] as const;
const SCOPES = ["account", "group", "bot", "conversation"] as const;
const HISTORY_ROLES = ["user", "assistant", "tool_result", "event"] as const;

function cleanTags(tags: readonly string[] | undefined): string[] {
  return [...new Set((tags ?? []).map((tag) => tag.trim()).filter((tag) => tag.length > 0))];
}

function recentItems(items: readonly MemoryItem[]): MemoryItem[] {
  return [...items].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, SECTION_ITEMS);
}

/**
 * Mirrors one accepted memory into memlog's L2 and stamps the event id back
 * onto the item through the caller's commit. Best-effort by contract: every
 * failure stays inside this function, so tool results and recall never depend
 * on memlog being up; the boot-time warm-up retries unmapped items.
 */
function mirrorRememberedToMemlog(
  memlog: MemlogBackend | undefined,
  target: MemoryItem | undefined,
  supersedes: string | undefined,
  stamp: (eventId: string) => Promise<void>,
): void {
  if (target === undefined || memlog === undefined || !memlog.enabled) return;
  void (async () => {
    try {
      const eventId = await memlog.record({
        text: target.text,
        role: memlogRoleFor(target),
        weight: memlogWeightFor(target),
        sessionId: memlogSessionFor(target),
        ...(supersedes !== undefined && isValidMemlogEventId(supersedes) ? { supersedes } : {}),
      });
      if (eventId === undefined) return;
      await stamp(eventId);
    } catch {
      // Best-effort mirror; warmMemlog retries on the next boot.
    }
  })();
}

export type MemoryExtensionOptions = {
  /** Confidence at or above which a proposal is accepted without review; 0 disables. */
  autoAcceptConfidence?: number;
  /** Optional L1/L2 SQLite history store for on-demand raw log retrieval. */
  history?: MemoryHistoryStore;
  /** Optional memlog backend: accepted memories are mirrored into its L2 log. */
  memlog?: MemlogBackend;
};

export function createMemoryExtension(search: MemorySearch, options: MemoryExtensionOptions = {}) {
  const history = options.history;
  const historyTools = history
    ? [
        defineTool({
          name: "set_state",
          description:
            "L1 State Memory (KV): set or update a mutable key-value state entry. Use L1 for things that change over time where the key stays stable and only the value updates (e.g. current_project, sleep_schedule, location, active_goal, health_status). For permanent profile/preferences use remember (L0).",
          parameters: obj({
            key: str({ description: "Stable state key (e.g. current_project, location, sleep_schedule).", minLength: 1, maxLength: 120 }),
            value: str({ description: "Current value for this key.", minLength: 1, maxLength: 2000 }),
            category: opt(str({ description: "Optional category (e.g. work, life, health, general).", maxLength: 40 })),
          }),
          replay: "safe",
          execute: async (args, api) => {
            const entry = history.setState(args.key, args.value, {
              ...(args.category !== undefined ? { category: args.category } : {}),
              now: api.now(),
            });
            return {
              output: [{ type: "text", text: `Updated L1 state [${entry.key}] = ${entry.value} (rev ${entry.revision}).` }],
              details: { key: entry.key, category: entry.category, revision: entry.revision },
            };
          },
        }),
        defineTool({
          name: "get_state",
          description:
            "L1 State Memory (KV): read one state key or list current mutable state entries by category or key prefix.",
          parameters: obj({
            key: opt(str({ description: "Exact key to read; omit to list states." })),
            category: opt(str({ description: "Optional category filter when listing." })),
            prefix: opt(str({ description: "Optional key prefix filter when listing." })),
            limit: opt(int({ minimum: 1, maximum: 100, description: "Max entries to return when listing (default 50)." })),
          }),
          execute: async (args) => {
            if (args.key !== undefined && args.key.trim().length > 0) {
              const entry = history.getState(args.key);
              if (!entry) {
                return {
                  output: [{ type: "text", text: `No L1 state found for key "${args.key}".` }],
                  details: { count: 0 },
                };
              }
              return {
                output: [{ type: "text", text: `[${entry.key}] (${entry.category}, rev ${entry.revision}): ${entry.value}` }],
                details: { count: 1 },
              };
            }
            const states = history.listStates({
              ...(args.category !== undefined ? { category: args.category } : {}),
              ...(args.prefix !== undefined ? { prefix: args.prefix } : {}),
              ...(args.limit !== undefined ? { limit: args.limit } : {}),
            });
            if (states.length === 0) {
              return {
                output: [{ type: "text", text: "No L1 state entries yet." }],
                details: { count: 0 },
              };
            }
            const lines = states.map((s) => `- ${s.key} = ${s.value} (${s.category}, rev ${s.revision})`);
            return {
              output: [{ type: "text", text: `L1 State Memory (${states.length}):\n${lines.join("\n")}` }],
              details: { count: states.length },
            };
          },
        }),
        defineTool({
          name: "delete_state",
          description: "L1 State Memory (KV): delete an obsolete state key.",
          parameters: obj({
            key: str({ description: "Exact state key to delete.", minLength: 1, maxLength: 120 }),
          }),
          replay: "safe",
          execute: async (args) => {
            const removed = history.deleteState(args.key);
            return removed
              ? { output: [{ type: "text", text: `Deleted L1 state "${args.key}".` }], details: { removed: true as boolean } }
              : { isError: true, output: [{ type: "text", text: `No L1 state found for key "${args.key}".` }], details: { removed: false as boolean } };
          },
        }),
        defineTool({
          name: "list_sessions",
          description:
            "L2 session index: list historical conversation sessions (newest first) with titles, timestamps, and entry/tool counts.",
          parameters: obj({
            query: opt(str({ description: "Optional substring filter on session title." })),
            limit: opt(int({ minimum: 1, maximum: 50, description: "Max sessions to return (default 20)." })),
            offset: opt(int({ minimum: 0, description: "Pagination offset (default 0)." })),
            include_archived: opt(bool({ description: "Include archived sessions (default false)." })),
          }),
          execute: async (args) => {
            await history.sync();
            const sessions = history.listSessions({
              ...(args.query !== undefined ? { query: args.query } : {}),
              ...(args.limit !== undefined ? { limit: args.limit } : {}),
              ...(args.offset !== undefined ? { offset: args.offset } : {}),
              ...(args.include_archived !== undefined ? { includeArchived: args.include_archived } : {}),
            });
            if (sessions.length === 0) {
              return {
                output: [{ type: "text", text: "No historical sessions found." }],
                details: { count: 0, ids: [] as string[] },
              };
            }
            const lines = sessions.map((s) => {
              const updated = new Date(s.updatedAt).toISOString();
              return `- [${s.conversationId}] "${s.title}" (${updated}, ${s.entryCount} entries, ${s.toolCallCount} tool calls)`;
            });
            return {
              output: [{ type: "text", text: `Historical sessions (${sessions.length}):\n${lines.join("\n")}` }],
              details: { count: sessions.length, ids: sessions.map((s) => s.conversationId) },
            };
          },
        }),
        defineTool({
          name: "search_history",
          description:
            "L2 hybrid search across all raw historical messages, tool calls (including exact commands/arguments), and tool results in SQLite. Combines exact FTS5/keyword search with embedding semantic fuzzy search (great for life-side or paraphrased queries).",
          parameters: obj({
            query: str({ description: "Keywords, command flags, error text, or fuzzy description to search for.", minLength: 1, maxLength: 2_000 }),
            conversation_id: opt(str({ description: "Optional conversation ID to restrict search to." })),
            role: opt(oneOf(HISTORY_ROLES, { description: "Optional role filter: user, assistant, tool_result, or event." })),
            tool_name: opt(str({ description: "Optional tool name filter (e.g. bash, read_file)." })),
            limit: opt(int({ minimum: 1, maximum: 50, description: "Max hits to return (default 10)." })),
          }),
          execute: async (args) => {
            await history.sync();
            const hits = await history.searchHistoryAsync(args.query, {
              ...(args.conversation_id !== undefined ? { conversationId: args.conversation_id } : {}),
              ...(args.role !== undefined ? { role: args.role as HistoryRole } : {}),
              ...(args.tool_name !== undefined ? { toolName: args.tool_name } : {}),
              ...(args.limit !== undefined ? { limit: args.limit } : {}),
            });
            if (hits.length === 0) {
              return {
                output: [{ type: "text", text: `No raw history matched "${args.query}".` }],
                details: { count: 0 },
              };
            }
            const lines = hits.map((h) => {
              const at = h.createdAt > 0 ? new Date(h.createdAt).toISOString() : "unknown-time";
              const tool = h.toolName ? ` tool=${h.toolName}` : "";
              const err = h.isError ? " [error]" : "";
              const match = h.matchType === "semantic" ? ` [semantic ${h.score ?? ""}]` : "";
              return `- [${h.conversationId}#${h.entryId}] (${h.role}${tool}${err}${match}, ${at}, "${h.sessionTitle}"): ${h.snippet}`;
            });
            return {
              output: [{ type: "text", text: `History matches for "${args.query}" (${hits.length}):\n${lines.join("\n")}` }],
              details: { count: hits.length },
            };
          },
        }),
        defineTool({
          name: "read_session",
          description:
            "L2 raw log reader: read exact raw entries (user messages, assistant replies, tool calls, tool results) from a historical session. Use around_entry_id after search_history to inspect full context around a hit.",
          parameters: obj({
            conversation_id: str({ description: "Conversation ID from list_sessions or search_history.", minLength: 1 }),
            around_entry_id: opt(int({ minimum: 1, description: "Center the window around this entry_id." })),
            after_entry_id: opt(int({ minimum: 0, description: "Read entries with entry_id > this value." })),
            before_entry_id: opt(int({ minimum: 1, description: "Read entries with entry_id < this value." })),
            limit: opt(int({ minimum: 1, maximum: 100, description: "Max entries to return (default 20)." })),
          }),
          execute: async (args) => {
            await history.sync();
            const result = history.readSession(args.conversation_id, {
              ...(args.around_entry_id !== undefined ? { aroundEntryId: args.around_entry_id } : {}),
              ...(args.after_entry_id !== undefined ? { afterEntryId: args.after_entry_id } : {}),
              ...(args.before_entry_id !== undefined ? { beforeEntryId: args.before_entry_id } : {}),
              ...(args.limit !== undefined ? { limit: args.limit } : {}),
            });
            if (result.entries.length === 0) {
              return {
                output: [{ type: "text", text: `No entries found for session ${args.conversation_id}.` }],
                details: { count: 0 },
              };
            }
            const header = result.session
              ? `Session [${result.session.conversationId}] "${result.session.title}" (${result.session.entryCount} total entries):`
              : `Session [${args.conversation_id}]:`;
            const blocks = result.entries.map((e) => {
              const at = e.createdAt > 0 ? new Date(e.createdAt).toISOString() : "unknown-time";
              const tool = e.toolName ? ` tool=${e.toolName}` : "";
              const err = e.isError ? " [error]" : "";
              return `--- #${e.entryId} ${e.role}${tool}${err} (${at}) ---\n${e.content}`;
            });
            return {
              output: [{ type: "text", text: `${header}\n\n${blocks.join("\n\n")}` }],
              details: { count: result.entries.length },
            };
          },
        }),
        defineTool({
          name: "query_memory_sql",
          description:
            "L2 read-only SQL query against the SQLite memory database. Available tables: state_memory(key, value, category, updated_at, revision), sessions(conversation_id, title, created_at, updated_at, archived, internal, entry_count, tool_call_count), entries(conversation_id, entry_id, kind, role, tool_name, is_error, content, created_at), entries_fts(conversation_id, entry_id, role, tool_name, content). Only SELECT/WITH/EXPLAIN queries are allowed.",
          parameters: obj({
            sql: str({ description: "Read-only SQL SELECT/WITH query.", minLength: 1, maxLength: 4000 }),
            limit: opt(int({ minimum: 1, maximum: 100, description: "Max rows to return (default 50)." })),
          }),
          execute: async (args) => {
            await history.sync();
            try {
              const result = history.querySql(args.sql, {
                ...(args.limit !== undefined ? { limit: args.limit } : {}),
              });
              const payload = JSON.stringify(
                { columns: result.columns, rowCount: result.rows.length, truncated: result.truncated, rows: result.rows },
                null,
                2,
              );
              return {
                output: [{ type: "text", text: payload }],
                details: { rowCount: result.rows.length, truncated: result.truncated, error: null as string | null },
              };
            } catch (error) {
              const msg = error instanceof Error ? error.message : String(error);
              return {
                isError: true,
                output: [{ type: "text", text: `SQL error: ${msg}` }],
                details: { rowCount: 0, truncated: false, error: msg },
              };
            }
          },
        }),
      ]
    : [];

  return defineExtension({
    name: "nova-memory",
  sections: [
    section("memory", async (input, context) => {
      const state = await input.read.snapshot(MemoryDoc, context);
      const items = state?.items ?? [];
      const l1States = history ? history.listStates({ limit: 30 }) : [];
      const guidance = [
        "You have a 3-tier durable long-term memory system:",
        "L0 (Stable profile & preferences): Rarely-changing facts, preferences, people, and decisions shown below and searchable via recall(query). Use remember(text, kind, tags, scope) for durable, long-lived knowledge. Do not store secrets or credentials.",
        ...(history
          ? [
              "L1 (Mutable State Memory KV): Key-value state where keys stay stable and values update over time (e.g. current_project, location, sleep_schedule, active_plan). Use set_state(key, value, category), get_state(key), and delete_state(key).",
              "L2 (Full raw SQLite history + embeddings): Every past message, tool call, and tool output is preserved verbatim without lossy summaries. Use search_history(query) (FTS5 + embedding fuzzy search for both technical and life-side queries), read_session(conversation_id, around_entry_id), list_sessions(), or query_memory_sql(sql).",
            ]
          : []),
        "Recall already respects scope boundaries: account, group, bot, and conversation.",
      ].join(" ");
      const parts: string[] = [guidance];
      if (items.length === 0) {
        parts.push("No saved L0 memories yet.");
      } else {
        parts.push(`Saved L0 memories (newest first):\n${recentItems(items).map(formatMemoryItem).join("\n")}`);
      }
      if (l1States.length > 0) {
        parts.push(
          `Current L1 state memory:\n${l1States.map((s) => `- ${s.key} = ${s.value} (${s.category})`).join("\n")}`,
        );
      }
      return parts.join("\n\n");
    }),
  ],
  tools: [
    defineTool({
      name: "remember",
      description:
        "Save a durable fact, preference, person, project, decision, procedure, or event to long-term memory. Use it for things worth remembering across conversations, not for ephemeral task state. Never store passwords, API keys, or other secrets.",
      parameters: obj({
        text: str({ description: "The memory, stated compactly in the user's own terms.", minLength: 1, maxLength: 4000 }),
        kind: opt(oneOf(KINDS, { description: "Memory kind (default fact)." })),
        tags: opt(arr(str({ maxLength: 40 }), { maxItems: 8, description: "Optional short tags." })),
        scope: opt(
          oneOf(SCOPES, {
            description:
              "Who can recall it later: account (every assistant), group (this team only), bot (this specialist only), conversation (this chat only). Defaults to account.",
          }),
        ),
        confidence: opt(int({ minimum: 0, maximum: 100, description: "Confidence percent, 0-100 (default 100)." })),
        supersedes: opt(
          arr(str({ maxLength: 64 }), {
            maxItems: 8,
            description: "Memory ids this one replaces. Old entries are kept for audit but expire immediately.",
          }),
        ),
      }),
      replay: "safe",
      execute: async (args, api, context) => {
        const text = args.text.trim();
        const tags = cleanTags(args.tags);
        const kind = (args.kind ?? "fact") as MemoryKind;
        const viewer = await resolveMemoryViewer(String(api.conversationId), api, context);
        const write = resolveWriteScope(args.scope as string | undefined, viewer);
        const scope = write.scope;
        const confidence = clampConfidence(args.confidence === undefined ? undefined : args.confidence / 100);
        const now = api.now();
        const accepted = shouldAutoAccept(confidence, options.autoAcceptConfidence ?? 0);
        let message = "";
        let id = "";
        let superseded: string[] = [];
        let mirrorTarget: MemoryItem | undefined;
        let supersededEventId: string | undefined;
        await api.commit(async (tx) => {
          const state = await tx.doc(MemoryDoc);
          const items = (state.items ??= []);
          const existing = items.find((item) => normalizeMemoryText(item.text) === normalizeMemoryText(text));
          if (existing) {
            existing.updatedAt = now;
            existing.tags = [...new Set([...existing.tags, ...tags])];
            existing.kind = kind;
            existing.scope = scope;
            existing.confidence = confidence;
            existing.revision += 1;
            id = existing.id;
            message = "Already remembered; memory updated.";
          } else {
            const item: MemoryItem = {
              id: randomUUID(),
              text,
              kind,
              scope,
              tags,
              // The agent proposes; the owner confirms. This memory is pending
              // and invisible to recall until approved — unless the owner has
              // set a confidence threshold, in which case it is accepted now.
              source: "agent",
              ...(accepted ? {} : { pending: true }),
              confidence,
              createdAt: now,
              updatedAt: now,
              useCount: 0,
              revision: 1,
              ...(write.conversationId !== undefined ? { conversationId: write.conversationId } : {}),
              ...(write.botId !== undefined ? { botId: write.botId } : {}),
              ...(write.groupId !== undefined ? { groupId: write.groupId } : {}),
            };
            items.push(item);
            if (items.length > MAX_ITEMS) items.splice(0, items.length - MAX_ITEMS);
            id = item.id;
            // Only accepted memories enter memlog; proposals wait for review.
            if (accepted) mirrorTarget = { ...item, tags: [...item.tags] };
            message = write.narrowed
              ? `Saved to long-term memory as account scope, because this chat has no ${args.scope} to attach it to.${accepted ? "" : " Waiting for confirmation."}`
              : `Saved to long-term memory.${accepted ? "" : " Waiting for confirmation."}`;
          }
          if (args.supersedes !== undefined && args.supersedes.length > 0) {
            superseded = applySupersede(items, id, args.supersedes, now);
            if (superseded.length > 0) {
              message += ` Superseded ${superseded.length} older memory(ies).`;
              const replaced = items.find((candidate) => candidate.id === superseded[0])?.memlogEventId;
              if (isValidMemlogEventId(replaced)) supersededEventId = replaced;
            }
          }
        }, context);
        search.markDirty();
        mirrorRememberedToMemlog(options.memlog, mirrorTarget, supersededEventId, async (eventId) => {
          await api.commit(async (tx) => {
            const state = await tx.doc(MemoryDoc);
            const stored = (state.items ?? []).find((candidate) => candidate.id === id);
            if (stored !== undefined && stored.memlogEventId === undefined) stored.memlogEventId = eventId;
          }, context);
          search.markDirty();
        });
        return {
          output: [{ type: "text", text: `${message} id=${id}` }],
          details: { id, kind, scope, superseded: superseded as string[] },
        };
      },
    }),
    defineTool({
      name: "recall",
      description:
        "Search long-term memory for facts, preferences, people, projects, procedures, or decisions. Call this before assuming something about the user; with no query it returns the most recent memories.",
      parameters: obj({
        query: opt(str({ description: "Words to search for; omit to list recent memories." })),
        kind: opt(oneOf(KINDS, { description: "Only return this kind." })),
        scope: opt(oneOf(SCOPES, { description: "Only return this scope." })),
        limit: opt(int({ minimum: 1, maximum: 20, description: "Maximum memories to return (default 6)." })),
      }),
      execute: async (args, api, context) => {
        const state = await api.snapshot(MemoryDoc, context);
        const items = state?.items ?? [];
        if (items.length === 0) {
          return {
            output: [{ type: "text", text: "No saved memories yet." }],
            details: { count: 0, ids: [] as string[], mode: "keyword" as const },
          };
        }
        const query = args.query?.trim() ?? "";
        const viewer = await resolveMemoryViewer(String(api.conversationId), api, context);
        const ranked = await search.search(items, query, {
          kind: args.kind as MemoryKind | undefined,
          scope: args.scope as MemoryScope | undefined,
          limit: args.limit ?? 6,
          conversationId: viewer.conversationId,
          ...(viewer.botId !== undefined ? { botId: viewer.botId } : {}),
          ...(viewer.groupId !== undefined ? { groupId: viewer.groupId } : {}),
        });
        const matches = ranked.items;
        const text =
          matches.length === 0
            ? `No memory matched "${query}".`
            : `Memories matching "${query || "recent"}":\n${matches.map(formatMemoryItem).join("\n")}`;
        return {
          output: [{ type: "text", text }],
          details: { count: matches.length, ids: matches.map((item) => item.id), mode: ranked.mode },
        };
      },
    }),
    defineTool({
      name: "update_memory",
      description: "Update an existing long-term memory by ID. Use recall first to find the ID.",
      parameters: obj({
        id: str({ description: "Memory ID shown by recall." }),
        text: opt(str({ description: "Replacement text.", minLength: 1, maxLength: 4000 })),
        kind: opt(oneOf(KINDS, { description: "New kind." })),
        tags: opt(arr(str({ maxLength: 40 }), { maxItems: 8, description: "Replacement tags." })),
        confidence: opt(int({ minimum: 0, maximum: 100, description: "Confidence percent, 0-100." })),
        valid_until: opt(str({ description: "ISO 8601 expiry time, or empty string to clear." })),
      }),
      replay: "safe",
      execute: async (args, api, context) => {
        const id = args.id.trim();
        let updated = false;
        let message = `No memory with id ${id}.`;
        let textEdit: MemoryItem | undefined;
        await api.commit(async (tx) => {
          const state = await tx.doc(MemoryDoc);
          const item = (state.items ?? []).find((candidate) => candidate.id === id);
          if (!item) return;
          const textChanged = args.text !== undefined && args.text.trim() !== item.text;
          if (args.text !== undefined) item.text = args.text.trim();
          if (args.kind !== undefined) item.kind = args.kind as MemoryKind;
          if (args.tags !== undefined) item.tags = cleanTags(args.tags);
          if (args.confidence !== undefined) item.confidence = clampConfidence(args.confidence / 100);
          if (args.valid_until !== undefined) {
            if (args.valid_until.trim().length === 0) {
              delete item.validUntil;
            } else {
              const parsed = Date.parse(args.valid_until);
              if (Number.isFinite(parsed)) item.validUntil = parsed;
            }
          }
          item.updatedAt = api.now();
          item.revision += 1;
          if (textChanged) textEdit = { ...item, tags: [...item.tags] };
          updated = true;
          message = `Updated memory ${id}.`;
        }, context);
        if (updated) search.markDirty();
        // A corrected text replaces its memlog event: the old one is demoted
        // via --supersedes, the corrected one becomes the ranked record.
        const edit = textEdit;
        if (edit !== undefined) {
          // The edit replaces the old event: stamp unconditionally so recall
          // follows the corrected text.
          mirrorRememberedToMemlog(options.memlog, edit, edit.memlogEventId, async (eventId) => {
            await api.commit(async (tx) => {
              const state = await tx.doc(MemoryDoc);
              const stored = (state.items ?? []).find((candidate) => candidate.id === edit.id);
              if (stored !== undefined) stored.memlogEventId = eventId;
            }, context);
            search.markDirty();
          });
        }
        return updated
          ? { output: [{ type: "text", text: message }], details: { updated, id } }
          : { isError: true, output: [{ type: "text", text: message }], details: { updated, id } };
      },
    }),
    defineTool({
      name: "forget",
      description: "Delete one long-term memory by its ID. Use recall first to find the ID.",
      parameters: obj({ id: str({ description: "The memory ID shown by recall." }) }),
      replay: "safe",
      execute: async (args, api, context) => {
        let removed: MemoryItem | undefined;
        await api.commit(async (tx) => {
          const state = await tx.doc(MemoryDoc);
          const items = state.items ?? [];
          const index = items.findIndex((item) => item.id === args.id.trim());
          if (index >= 0) removed = items.splice(index, 1)[0];
        }, context);
        if (removed) search.markDirty();
        if (!removed) {
          return {
            isError: true,
            output: [{ type: "text", text: `No memory with id ${args.id}.` }],
            details: { removed: false, id: null },
          };
        }
        // Forgetting retracts the memlog event too: it leaves recall while the
        // append-only raw history stays intact for audit.
        if (removed.memlogEventId !== undefined) {
          void options.memlog?.retract(removed.memlogEventId, "removed from nova memory");
        }
        return {
          output: [{ type: "text", text: `Forgot: ${removed.text}` }],
          details: { removed: true, id: removed.id },
        };
      },
    }),
    ...historyTools,
    ],
  });
}
