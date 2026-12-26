import { filterMemoryItems, rankMemoryItems, rankMemoryItemsHybrid, rankMemoryItemsRRF } from "./service.ts";
import type { MemoryItem, MemoryQuery, MemoryRankingMode } from "./types.ts";
import type { MemlogBackend, MemlogStatus } from "./memlog.ts";
import { createHashEmbeddingProvider, createRemoteEmbeddingProvider, type EmbeddingProvider } from "./embeddings.ts";
import { createRemoteReranker, type MemoryReranker } from "./rerank.ts";
import { MemoryVectorIndex } from "./vector-index.ts";
import type { VectorIndexStatus } from "./vector-index.ts";

/**
 * Recall cost is O(terms × items) in JavaScript — every term is matched
 * against every memory — and the query itself is sent to a remote embedder
 * when one is configured. A pasted 100 KB document must not become the search
 * key, so ranking only ever sees the first MAX_QUERY_CHARS characters. For a
 * real query the cap is invisible: nobody searches memory with a 2,000-char
 * phrase, and the head of a long query carries all the signal anyway.
 */
export const MAX_QUERY_CHARS = 2_000;

export type MemoryRerankMode = "off" | "remote";

export type MemorySearchStatus = VectorIndexStatus & {
  readonly ranking: MemoryRankingMode;
  readonly rerank: MemoryRerankMode;
  /** Present when a memlog backend is wired in, enabled or not. */
  readonly memlog?: MemlogStatus;
};

export type MemorySearchConfig = {
  readonly mode: "off" | "lexical" | "remote";
  readonly ranking?: MemoryRankingMode;
  readonly indexPath: string;
  readonly embeddingBaseUrl?: string;
  readonly embeddingApiKey?: string;
  readonly embeddingModel?: string;
  readonly embeddingDim: number;
  readonly rerank?: {
    readonly mode: MemoryRerankMode;
    readonly baseUrl?: string;
    readonly apiKey?: string;
    readonly model?: string;
    readonly timeoutMs?: number;
    readonly candidates?: number;
  };
  /** Optional memlog backend: ranks recall over memlog's full-history index. */
  readonly memlog?: MemlogBackend;
};

export function createEmbeddingProvider(config: MemorySearchConfig): EmbeddingProvider | undefined {
  if (config.mode === "off") return undefined;
  if (config.mode === "remote") {
    if (!config.embeddingBaseUrl || !config.embeddingApiKey || !config.embeddingModel) {
      console.warn("[nova] memory vectors set to remote but embedding config is incomplete; using lexical vectors");
      return createHashEmbeddingProvider();
    }
    return createRemoteEmbeddingProvider({
      baseUrl: config.embeddingBaseUrl,
      apiKey: config.embeddingApiKey,
      model: config.embeddingModel,
      dim: config.embeddingDim,
    });
  }
  return createHashEmbeddingProvider();
}

function createReranker(config: MemorySearchConfig): MemoryReranker | undefined {
  const rerank = config.rerank;
  if (rerank?.mode !== "remote") return undefined;
  if (!rerank.baseUrl || !rerank.model) {
    console.warn("[nova] memory rerank set to remote but rerank config is incomplete");
    return undefined;
  }
  return createRemoteReranker({
    baseUrl: rerank.baseUrl,
    ...(rerank.apiKey !== undefined ? { apiKey: rerank.apiKey } : {}),
    model: rerank.model,
    ...(rerank.timeoutMs !== undefined ? { timeoutMs: rerank.timeoutMs } : {}),
  });
}

export function createMemorySearch(config: MemorySearchConfig): MemorySearch {
  const provider = createEmbeddingProvider(config);
  const reranker = createReranker(config);
  const index = provider ? new MemoryVectorIndex(config.indexPath, provider) : undefined;
  index?.open();
  return new MemorySearch(index, {
    ranking: config.ranking ?? "tiered",
    ...(reranker !== undefined ? { reranker } : {}),
    ...(config.rerank?.candidates !== undefined ? { rerankCandidates: config.rerank.candidates } : {}),
    ...(config.memlog !== undefined ? { memlog: config.memlog } : {}),
  });
}

export type MemorySearchResult = {
  readonly items: MemoryItem[];
  readonly mode: "keyword" | "hybrid" | "rrf" | "memlog";
  readonly vectorHit: number;
  readonly reranked: boolean;
};

/**
 * The single read path for memory ranking.
 *
 * Keeps the vector index honest (one sync per mutation, not per query), and
 * degrades to pure keyword ranking whenever vectors are disabled or the
 * embedding provider fails. Callers never have to know which mode ran.
 */
export class MemorySearch {
  readonly index: MemoryVectorIndex | undefined;
  private readonly ranking: MemoryRankingMode;
  private readonly reranker: MemoryReranker | undefined;
  private readonly rerankCandidates: number;
  private readonly memlog: MemlogBackend | undefined;
  private dirty = 1;
  private pendingSync: Promise<void> | undefined;

  constructor(
    index: MemoryVectorIndex | undefined,
    options: {
      readonly ranking?: MemoryRankingMode;
      readonly reranker?: MemoryReranker;
      readonly rerankCandidates?: number;
      readonly memlog?: MemlogBackend;
    } = {},
  ) {
    this.index = index;
    this.ranking = options.ranking ?? "tiered";
    this.reranker = options.reranker;
    this.rerankCandidates = Math.min(50, Math.max(10, Math.floor(options.rerankCandidates ?? 30)));
    this.memlog = options.memlog;
  }

  markDirty(): void {
    this.dirty += 1;
  }

  /**
   * Sync the index outside of a query, so status and the UI list stay truthful.
   *
   * Concurrent searches share one sync: a write that lands while it runs bumps
   * the version, and the next query syncs again instead of losing the change.
   */
  async prepare(items: readonly MemoryItem[]): Promise<void> {
    const index = this.index;
    if (!index?.enabled || this.dirty === 0) return;
    if (this.pendingSync) return this.pendingSync;
    const version = this.dirty;
    this.pendingSync = (async () => {
      const synced = await index.sync(items);
      if (synced && this.dirty === version) this.dirty = 0;
    })().finally(() => {
      this.pendingSync = undefined;
    });
    return this.pendingSync;
  }

  get status(): MemorySearchStatus {
    return {
      ...(this.index?.status() ?? { enabled: false, provider: "none", kind: "lexical" as const, dim: 0, indexed: 0 }),
      ranking: this.ranking,
      rerank: this.reranker !== undefined ? "remote" : "off",
      ...(this.memlog !== undefined ? { memlog: this.memlog.status() } : {}),
    };
  }

  /**
   * The single read path for memory ranking.
   *
   * With an enabled memlog backend, memlog's BM25 index over the full mirrored
   * history decides the order; nova's store still decides visibility (pending,
   * expired, kind, scope filters apply to memlog candidates too) and fills any
   * slots memlog could not map. Any memlog problem — disabled, slow, broken —
   * falls through to the built-in ranker unchanged.
   */
  async search(items: readonly MemoryItem[], query: string, options: MemoryQuery = {}): Promise<MemorySearchResult> {
    const capped = query.length > MAX_QUERY_CHARS ? query.slice(0, MAX_QUERY_CHARS) : query;
    const limit = Math.min(50, Math.max(1, options.limit ?? 6));
    const memlog = this.memlog;
    if (memlog !== undefined && memlog.enabled && query.trim().length > 0) {
      const viaMemlog = await this.searchViaMemlog(items, capped, options, limit);
      if (viaMemlog !== undefined) return viaMemlog;
    }
    return this.builtinSearch(items, capped, options, limit);
  }

  /**
   * memlog-ordered recall. Returns `undefined` whenever memlog cannot serve the
   * query (failure, no hits, or no mappable visible items) so the caller falls
   * back to the built-in ranker instead of returning a worse result.
   */
  private async searchViaMemlog(
    items: readonly MemoryItem[],
    query: string,
    options: MemoryQuery,
    limit: number,
  ): Promise<MemorySearchResult | undefined> {
    const memlog = this.memlog;
    if (memlog === undefined) return undefined;
    try {
      // Ask for more than the limit: some hits map to pending/expired/out-of-scope
      // items and are filtered out, and the built-in ranker fills the remainder.
      const hits = await memlog.search(query, Math.min(50, limit * 2));
      if (hits.length === 0) return undefined;
      const byEventId = new Map<string, MemoryItem>();
      for (const item of items) {
        if (item.memlogEventId !== undefined && !byEventId.has(item.memlogEventId)) {
          byEventId.set(item.memlogEventId, item);
        }
      }
      // Visibility is nova's job, not memlog's: the authoritative store's filters
      // decide what a memlog hit may surface as.
      const visible = new Set(filterMemoryItems(items, options).map((item) => item.id));
      const ordered: MemoryItem[] = [];
      const seen = new Set<string>();
      for (const hit of hits) {
        const item = byEventId.get(hit.eventId);
        if (item === undefined || seen.has(item.id) || !visible.has(item.id)) continue;
        seen.add(item.id);
        ordered.push(item);
        if (ordered.length >= limit) break;
      }
      if (ordered.length === 0) return undefined;
      if (ordered.length >= limit) {
        return { items: ordered, mode: "memlog", vectorHit: 0, reranked: false };
      }
      const fill = (await this.builtinSearch(items, query, { ...options, limit }, limit)).items.filter(
        (item) => !seen.has(item.id),
      );
      return { items: [...ordered, ...fill].slice(0, limit), mode: "memlog", vectorHit: 0, reranked: false };
    } catch {
      return undefined;
    }
  }

  private async builtinSearch(
    items: readonly MemoryItem[],
    capped: string,
    options: MemoryQuery,
    limit: number,
  ): Promise<MemorySearchResult> {
    const candidateLimit = this.reranker !== undefined ? Math.max(limit, this.rerankCandidates) : limit;
    const queryOptions: MemoryQuery = { ...options, limit: candidateLimit };
    if (!this.index?.enabled) {
      const keyword = rankMemoryItems(items, capped, queryOptions);
      const reranked = await this.rerank(capped, keyword, limit);
      return { items: reranked.items, mode: "keyword", vectorHit: 0, reranked: reranked.applied };
    }
    await this.prepare(items);
    const similarities = await this.index.similarities(capped, items);
    const base = this.ranking === "rrf"
      ? rankMemoryItemsRRF(items, capped, queryOptions, similarities)
      : rankMemoryItemsHybrid(items, capped, queryOptions, similarities);
    const reranked = await this.rerank(capped, base, limit);
    let vectorHit = 0;
    for (const item of base) {
      if (similarities.has(item.id)) vectorHit += 1;
    }
    return {
      items: reranked.items,
      mode: similarities.size > 0 ? (this.ranking === "rrf" ? "rrf" : "hybrid") : "keyword",
      vectorHit,
      reranked: reranked.applied,
    };
  }

  private async rerank(
    query: string,
    ranked: readonly MemoryItem[],
    limit: number,
  ): Promise<{ items: MemoryItem[]; applied: boolean }> {
    if (this.reranker === undefined || query.trim().length === 0 || ranked.length <= 1) {
      return { items: [...ranked].slice(0, limit), applied: false };
    }
    const scores = await this.reranker.rerank(query, ranked);
    if (scores === undefined) return { items: [...ranked].slice(0, limit), applied: false };
    const original = new Map(ranked.map((item, index) => [item.id, index]));
    const ordered = [...ranked].sort(
      (a, b) =>
        (scores.get(b.id) ?? 0) - (scores.get(a.id) ?? 0) ||
        (original.get(a.id) ?? 0) - (original.get(b.id) ?? 0),
    );
    return { items: ordered.slice(0, limit), applied: true };
  }
}
