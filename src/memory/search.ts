import { rankMemoryItems, rankMemoryItemsHybrid } from "./service.ts";
import type { MemoryItem, MemoryQuery } from "./types.ts";
import { createHashEmbeddingProvider, createRemoteEmbeddingProvider, type EmbeddingProvider } from "./embeddings.ts";
import { MemoryVectorIndex } from "./vector-index.ts";
import type { VectorIndexStatus } from "./vector-index.ts";

export type MemorySearchStatus = VectorIndexStatus;

export type MemorySearchConfig = {
  readonly mode: "off" | "lexical" | "remote";
  readonly indexPath: string;
  readonly embeddingBaseUrl?: string;
  readonly embeddingApiKey?: string;
  readonly embeddingModel?: string;
  readonly embeddingDim: number;
};

export function createEmbeddingProvider(config: MemorySearchConfig): EmbeddingProvider | undefined {
  if (config.mode === "off") return undefined;
  if (config.mode === "remote") {
    if (!config.embeddingBaseUrl || !config.embeddingApiKey || !config.embeddingModel) {
      console.warn("[aedot] memory vectors set to remote but embedding config is incomplete; using lexical vectors");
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

export function createMemorySearch(config: MemorySearchConfig): MemorySearch {
  const provider = createEmbeddingProvider(config);
  if (!provider) return new MemorySearch(undefined);
  const index = new MemoryVectorIndex(config.indexPath, provider);
  index.open();
  return new MemorySearch(index);
}

export type MemorySearchResult = {
  readonly items: MemoryItem[];
  readonly mode: "keyword" | "hybrid";
  readonly vectorHit: number;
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
  private dirty = true;

  constructor(index: MemoryVectorIndex | undefined) {
    this.index = index;
  }

  markDirty(): void {
    this.dirty = true;
  }

  /** Sync the index outside of a query, so status and the UI list stay truthful. */
  async prepare(items: readonly MemoryItem[]): Promise<void> {
    if (!this.index?.enabled || !this.dirty) return;
    await this.index.sync(items);
    this.dirty = false;
  }

  get status(): MemorySearchStatus {
    return this.index?.status() ?? { enabled: false, provider: "none", kind: "lexical" as const, dim: 0, indexed: 0 };
  }

  async search(items: readonly MemoryItem[], query: string, options: MemoryQuery = {}): Promise<MemorySearchResult> {
    if (!this.index?.enabled) return { items: rankMemoryItems(items, query, options), mode: "keyword", vectorHit: 0 };
    await this.prepare(items);
    const similarities = await this.index.similarities(query, items);
    const ranked = rankMemoryItemsHybrid(items, query, options, similarities);
    let vectorHit = 0;
    for (const item of ranked) {
      if (similarities.has(item.id)) vectorHit += 1;
    }
    return { items: ranked, mode: similarities.size > 0 ? "hybrid" : "keyword", vectorHit };
  }
}
