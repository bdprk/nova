import type { MemoryFact } from "../docs.ts";
import type { MemoryItem, MemoryKind, MemoryQuery, MemoryViewer } from "./types.ts";

const KIND_WEIGHT: Record<MemoryKind, number> = {
  preference: 3,
  decision: 3,
  person: 2,
  project: 2,
  procedure: 1,
  fact: 1,
  event: 0,
};

export function normalizeMemoryText(text: string): string {
  return text.trim().replace(/\s+/g, " ").toLowerCase();
}

export function searchTerms(query: string): string[] {
  const normalized = normalizeMemoryText(query);
  const terms = new Set<string>();
  for (const word of normalized.match(/[a-z0-9_]{2,}/g) ?? []) terms.add(word);
  for (const run of normalized.match(/[\u3400-\u9fff]+/g) ?? []) {
    terms.add(run);
    if (run.length > 2) {
      for (let index = 0; index < run.length - 1; index++) terms.add(run.slice(index, index + 2));
    }
  }
  return [...terms];
}

export function isMemoryExpired(item: MemoryItem, now = Date.now()): boolean {
  return item.validUntil !== undefined && item.validUntil <= now;
}

function confidenceFactor(item: MemoryItem): number {
  return 0.6 + Math.min(1, Math.max(0, item.confidence)) * 0.4;
}

export function scoreMemoryItem(item: MemoryItem, query: string, terms: readonly string[], now = Date.now()): number {
  const text = normalizeMemoryText(item.text);
  const tags = item.tags.map(normalizeMemoryText);
  const normalizedQuery = normalizeMemoryText(query);
  let score = 0;
  if (normalizedQuery.length > 0 && text.includes(normalizedQuery)) score += 14;
  for (const term of terms) {
    if (text.includes(term)) score += Math.min(6, term.length);
    if (tags.some((tag) => tag.includes(term))) score += 4;
  }
  if (score === 0) return 0;
  score += KIND_WEIGHT[item.kind];
  const ageDays = Math.max(0, (now - item.updatedAt) / 86_400_000);
  score += Math.max(0, 4 - ageDays / 14);
  return score * confidenceFactor(item);
}

/**
 * Resolves a caller-supplied limit into the range the rankers support. A
 * malformed limit (NaN from a URL parameter, say) must fall back to the
 * default instead of travelling into Math.min/slice, where NaN silently
 * empties every result list.
 */
function resolveLimit(options: MemoryQuery, fallback: number): number {
  const raw = options.limit;
  return Math.min(50, Math.max(1, raw !== undefined && Number.isFinite(raw) ? raw : fallback));
}

export function rankMemoryItems(items: readonly MemoryItem[], query: string, options: MemoryQuery = {}, now = Date.now()): MemoryItem[] {
  const limit = resolveLimit(options, 6);
  const candidates = filterMemoryItems(items, options, now);
  if (query.trim().length === 0) {
    return [...candidates]
      .sort((a, b) => b.updatedAt - a.updatedAt || KIND_WEIGHT[b.kind] - KIND_WEIGHT[a.kind])
      .slice(0, limit);
  }
  const terms = searchTerms(query);
  return candidates
    .map((item) => ({ item, score: scoreMemoryItem(item, query, terms, now) }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || b.item.updatedAt - a.item.updatedAt)
    .slice(0, limit)
    .map((entry) => entry.item);
}

/**
 * Whether a viewer may see one memory.
 *
 * This is the whole isolation rule, in one place, so the tool path and the HTTP
 * path cannot disagree:
 *
 *   account      — every bot in the account
 *   group        — only inside the group that owns it
 *   bot          — only to that bot
 *   conversation — only in the conversation that owns it
 *
 * A viewer with no bot id therefore sees account memories plus its own
 * conversation, and nothing else. Failing narrow is the intended direction.
 */
export function isVisibleTo(item: MemoryItem, viewer: MemoryViewer): boolean {
  switch (item.scope) {
    case "account":
      return true;
    case "group":
      if (item.groupId === undefined) return false;
      return viewer.groupId !== undefined && item.groupId === viewer.groupId;
    case "bot":
      if (item.botId === undefined) return false;
      return viewer.botId !== undefined && item.botId === viewer.botId;
    case "conversation":
      if (item.conversationId === undefined) return false;
      return viewer.conversationId !== undefined && item.conversationId === viewer.conversationId;
    default:
      return false;
  }
}

/**
 * Turns the optional scoping fields on a query into the viewer they describe.
 *
 * `scoped: false` returns `undefined`, which means "do not filter" — that is the
 * admin drawer's path, and it is opt-in.
 */
export function viewerFromQuery(query: MemoryQuery): MemoryViewer | undefined {
  if (query.scoped === false) return undefined;
  return {
    ...(query.conversationId !== undefined ? { conversationId: query.conversationId } : {}),
    ...(query.botId !== undefined ? { botId: query.botId } : {}),
    ...(query.groupId !== undefined ? { groupId: query.groupId } : {}),
  };
}

export function filterMemoryItems(items: readonly MemoryItem[], options: MemoryQuery = {}, now = Date.now()): MemoryItem[] {
  const viewer = viewerFromQuery(options);
  return items.filter((item) => {
    // A proposed memory is not knowledge yet: it is invisible to recall until
    // the owner confirms it. That is the whole point of the inbox, so the filter
    // sits here rather than in each caller.
    if (item.pending === true && options.includePending !== true) return false;
    if (!options.includeExpired && isMemoryExpired(item, now)) return false;
    if (options.kind !== undefined && item.kind !== options.kind) return false;
    if (options.scope !== undefined && item.scope !== options.scope) return false;
    if (viewer !== undefined && !isVisibleTo(item, viewer)) return false;
    return true;
  });
}

/**
 * Contradiction handling.
 *
 * A new memory can declare that it replaces an older one. The old item is kept
 * (never deleted) so the user can audit what the agent used to believe; it is
 * simply given an expiry so ranking stops returning it. Returns the ids that
 * were actually superseded.
 */
export function applySupersede(
  items: MemoryItem[],
  replacementId: string,
  supersededIds: readonly string[],
  now = Date.now(),
): string[] {
  const applied: string[] = [];
  for (const id of new Set(supersededIds)) {
    if (id === replacementId) continue;
    const old = items.find((item) => item.id === id);
    if (!old) continue;
    if (old.validUntil !== undefined && old.validUntil <= now) continue;
    old.validUntil = now;
    old.updatedAt = now;
    old.revision += 1;
    applied.push(old.id);
  }
  return applied;
}

export function memoryStats(items: readonly MemoryItem[], now = Date.now()) {
  const byKind: Record<string, number> = {};
  let expired = 0;
  let superseded = 0;
  let pending = 0;
  for (const item of items) {
    byKind[item.kind] = (byKind[item.kind] ?? 0) + 1;
    if (isMemoryExpired(item, now)) expired += 1;
    if (item.supersedes !== undefined) superseded += 1;
    if (item.pending === true) pending += 1;
  }
  return { total: items.length, expired, superseded, pending, byKind };
}

/**
 * Hybrid ranking: keyword score plus cosine similarity from the vector index.
 *
 * Keyword score stays authoritative because it is explainable — a user can see
 * why a memory matched. Vector similarity only re-orders and rescues items that
 * keyword matching missed entirely (paraphrase, word order, partial tokens).
 * Items with no similarity entry score exactly as they do today.
 */
export function rankMemoryItemsHybrid(
  items: readonly MemoryItem[],
  query: string,
  options: MemoryQuery = {},
  similarities: ReadonlyMap<string, number> = new Map(),
  now = Date.now(),
): MemoryItem[] {
  const limit = resolveLimit(options, 6);
  const candidates = filterMemoryItems(items, options, now);
  if (query.trim().length === 0) {
    return [...candidates]
      .sort((a, b) => b.updatedAt - a.updatedAt || KIND_WEIGHT[b.kind] - KIND_WEIGHT[a.kind])
      .slice(0, limit);
  }
  const terms = searchTerms(query);
  const scored = candidates.map((item) => {
    const keyword = scoreMemoryItem(item, query, terms, now);
    const similarity = Math.max(0, similarities.get(item.id) ?? 0);
    // A vector hit alone is weak evidence; require 0.35 cosine before it can
    // surface an item that keyword search would have dropped.
    // Keyword order is never rewritten by a vector score: if the user's own
    // words matched, that ordering stands. Vectors only rescue items keyword
    // matching missed, which keeps ranking stable and explainable.
    if (keyword > 0) {
      // scoreMemoryItem already applied the confidence factor; applying it a
      // second time would square it and reorder confidence-heavy items.
      return { item, score: keyword, keyword };
    }
    const vector = similarity >= 0.35 ? similarity * 12 : 0;
    if (vector === 0) return { item, score: 0, keyword: 0 };
    const recency = Math.max(0, 3 - Math.max(0, (now - item.updatedAt) / 86_400_000) / 30);
    return {
      item,
      score: (vector + recency) * confidenceFactor(item),
      keyword: 0,
    };
  });
  return scored
    .filter((entry) => entry.score > 0)
    // Keyword hits form a hard tier: a fuzzy-only match never outranks a memory
    // the user's own words already matched, no matter how similar the vector is.
    .sort(
      (a, b) =>
        Number(b.keyword > 0) - Number(a.keyword > 0) ||
        b.score - a.score ||
        b.item.updatedAt - a.item.updatedAt,
    )
    .slice(0, limit)
    .map((entry) => entry.item);
}

/**
 * Reciprocal-rank fusion over the keyword and vector arms.
 *
 * RRF compares ranks instead of raw scores, so a keyword score (which carries
 * kind, recency and confidence) and a cosine similarity (0..1) can be combined
 * without inventing a shared scale. The top of each arm is capped so a long
 * tail of weak matches cannot outvote the head. Ties fall back to the keyword
 * score, then the vector score, then recency.
 */
export function rankMemoryItemsRRF(
  items: readonly MemoryItem[],
  query: string,
  options: MemoryQuery = {},
  similarities: ReadonlyMap<string, number> = new Map(),
  now = Date.now(),
): MemoryItem[] {
  const limit = resolveLimit(options, 6);
  const candidates = filterMemoryItems(items, options, now);
  if (query.trim().length === 0) {
    return [...candidates]
      .sort((a, b) => b.updatedAt - a.updatedAt || KIND_WEIGHT[b.kind] - KIND_WEIGHT[a.kind])
      .slice(0, limit);
  }
  const terms = searchTerms(query);
  const scored = candidates.map((item) => ({
    item,
    keyword: scoreMemoryItem(item, query, terms, now),
    similarity: Math.max(0, similarities.get(item.id) ?? 0),
  }));
  const keywordRanked = scored
    .filter((entry) => entry.keyword > 0)
    .sort((a, b) => b.keyword - a.keyword || b.item.updatedAt - a.item.updatedAt)
    .slice(0, RRF_LIST_LIMIT);
  const vectorRanked = scored
    .filter((entry) => entry.similarity >= 0.35)
    .sort((a, b) => b.similarity - a.similarity || b.item.updatedAt - a.item.updatedAt)
    .slice(0, RRF_LIST_LIMIT);
  const fused = new Map<string, number>();
  for (const [list, weight] of [
    [keywordRanked, RRF_KEYWORD_WEIGHT],
    [vectorRanked, RRF_VECTOR_WEIGHT],
  ] as const) {
    list.forEach((entry, index) => {
      fused.set(entry.item.id, (fused.get(entry.item.id) ?? 0) + weight / (RRF_K + index + 1));
    });
  }
  return scored
    .filter((entry) => fused.has(entry.item.id))
    .sort(
      (a, b) =>
        (fused.get(b.item.id) ?? 0) - (fused.get(a.item.id) ?? 0) ||
        b.keyword - a.keyword ||
        b.similarity - a.similarity ||
        b.item.updatedAt - a.item.updatedAt,
    )
    .slice(0, limit)
    .map((entry) => entry.item);
}

const RRF_K = 10;
const RRF_LIST_LIMIT = 100;
const RRF_KEYWORD_WEIGHT = 2;
const RRF_VECTOR_WEIGHT = 1;

export function legacyFactToMemory(fact: MemoryFact): MemoryItem {
  return {
    id: fact.id,
    text: fact.text,
    kind: "fact",
    scope: "account",
    tags: [...fact.tags],
    source: "user",
    confidence: 1,
    createdAt: fact.createdAt,
    updatedAt: fact.updatedAt,
    useCount: 0,
    revision: 1,
  };
}

export function memoryToLegacyFact(item: MemoryItem): MemoryFact {
  return {
    id: item.id,
    text: item.text,
    tags: [...item.tags],
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  };
}

/**
 * Whether a proposed memory is trustworthy enough to skip review.
 *
 * The owner decides the threshold once (0 disables it); a proposal above it is
 * accepted in the same commit, so the inbox is for the uncertain rest rather
 * than a toll booth on every write.
 */
export function shouldAutoAccept(confidence: number, threshold: number): boolean {
  if (threshold <= 0 || threshold > 1) return false;
  return confidence >= threshold;
}

export function clampConfidence(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return 1;
  return Math.min(1, Math.max(0, value));
}

export function formatMemoryItem(item: MemoryItem): string {
  const expiry = item.validUntil !== undefined ? `, expires ${new Date(item.validUntil).toISOString()}` : "";
  return `- [${item.id}] (${item.kind}/${item.scope}, confidence ${item.confidence.toFixed(2)}${expiry}) ${item.text}${
    item.tags.length > 0 ? ` (tags: ${item.tags.join(", ")})` : ""
  }`;
}
