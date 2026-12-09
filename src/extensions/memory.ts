import { randomUUID } from "node:crypto";
import { defineExtension, defineTool, section } from "@earendil-works/pi-durable";
import { arr, int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { MemoryDoc } from "../docs.ts";
import {
  applySupersede,
  clampConfidence,
  formatMemoryItem,
  normalizeMemoryText,
  shouldAutoAccept,
} from "../memory/service.ts";
import type { MemorySearch } from "../memory/search.ts";
import type { MemoryItem, MemoryKind, MemoryScope } from "../memory/types.ts";
import { resolveMemoryViewer, resolveWriteScope } from "../memory/viewer.ts";

const MAX_ITEMS = 2_000;
const SECTION_ITEMS = 30;
const KINDS = ["fact", "preference", "person", "project", "decision", "procedure", "event"] as const;
const SCOPES = ["account", "group", "bot", "conversation"] as const;

function cleanTags(tags: readonly string[] | undefined): string[] {
  return [...new Set((tags ?? []).map((tag) => tag.trim()).filter((tag) => tag.length > 0))];
}

function recentItems(items: readonly MemoryItem[]): MemoryItem[] {
  return [...items].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, SECTION_ITEMS);
}

export type MemoryExtensionOptions = {
  /** Confidence at or above which a proposal is accepted without review; 0 disables. */
  autoAcceptConfidence?: number;
};

export function createMemoryExtension(search: MemorySearch, options: MemoryExtensionOptions = {}) {
  return defineExtension({
    name: "nova-memory",
  sections: [
    section("memory", async (input, context) => {
      const state = await input.read.snapshot(MemoryDoc, context);
      const items = state?.items ?? [];
      const guidance = [
        "You have durable long-term memory. Some of it is shared across the whole account, some belongs to this bot, this group, or this chat.",
        "Call recall(query) when past preferences, people, projects, or decisions could matter. Recall already respects the boundaries: you see account memory, this group's memory, this bot's private memory, and this conversation's, and nothing else.",
        "Call remember(text, kind, tags, scope) when the user states a stable preference, fact, or decision worth keeping. Scope decides who can recall it later: account for things about the person that every assistant should know, bot for how this specialist should work, group for facts that belong to this team, conversation for this thread only.",
        "Kinds: fact, preference, person, project, decision, procedure, event. Use preference for stable likes/dislikes and decision for choices the user made.",
        "Do not store secrets, credentials, or one-off task details.",
      ].join(" ");
      if (items.length === 0) return `${guidance}\n\nNo saved memories yet.`;
      return `${guidance}\n\nSaved memories (newest first):\n${recentItems(items).map(formatMemoryItem).join("\n")}`;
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
        let message = "";
        let id = "";
        let superseded: string[] = [];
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
              ...(shouldAutoAccept(confidence, options.autoAcceptConfidence ?? 0) ? {} : { pending: true }),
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
            message = write.narrowed
              ? `Saved to long-term memory as account scope, because this chat has no ${args.scope} to attach it to.${shouldAutoAccept(confidence, options.autoAcceptConfidence ?? 0) ? "" : " Waiting for confirmation."}`
              : `Saved to long-term memory.${shouldAutoAccept(confidence, options.autoAcceptConfidence ?? 0) ? "" : " Waiting for confirmation."}`;
          }
          if (args.supersedes !== undefined && args.supersedes.length > 0) {
            superseded = applySupersede(items, id, args.supersedes, now);
            if (superseded.length > 0) message += ` Superseded ${superseded.length} older memory(ies).`;
          }
        }, context);
        search.markDirty();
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
        await api.commit(async (tx) => {
          const state = await tx.doc(MemoryDoc);
          const item = (state.items ?? []).find((candidate) => candidate.id === id);
          if (!item) return;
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
          updated = true;
          message = `Updated memory ${id}.`;
        }, context);
        if (updated) search.markDirty();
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
        return {
          output: [{ type: "text", text: `Forgot: ${removed.text}` }],
          details: { removed: true, id: removed.id },
        };
      },
    }),
    ],
  });
}
