import type { MemoryItem } from "./types.ts";

/**
 * A reranker scores query/candidate pairs directly, which is different from
 * comparing two independently produced embeddings. Providers fail soft, like
 * embedding providers: a missing or broken backend leaves the pre-rerank order
 * in place rather than failing recall.
 */
export type MemoryReranker = {
  readonly id: string;
  rerank(
    query: string,
    items: readonly MemoryItem[],
  ): Promise<ReadonlyMap<string, number> | undefined>;
};

export type RemoteRerankOptions = {
  readonly baseUrl: string;
  readonly apiKey?: string;
  readonly model: string;
  readonly timeoutMs?: number;
};

type RerankRow = {
  index?: unknown;
  relevance_score?: unknown;
  score?: unknown;
};

/**
 * OpenAI-compatible `/rerank` shape used by Cohere, Jina and BGE gateways:
 * `{ model, query, documents, top_n }` in, `{ results: [{ index, relevance_score }] }`
 * out. A gateway that returns the same rows under `data` is accepted too.
 */
function rerankText(item: MemoryItem): string {
  const tags = item.tags.length > 0 ? ` | ${item.tags.join(", ")}` : "";
  return `${item.kind}: ${item.text}${tags}`;
}

export function createRemoteReranker(options: RemoteRerankOptions): MemoryReranker {
  const base = options.baseUrl.replace(/\/+$/, "");
  const timeoutMs = options.timeoutMs ?? 8_000;
  return {
    id: `remote-${options.model}`,
    async rerank(query, items) {
      if (items.length === 0) return new Map();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const headers: Record<string, string> = { "content-type": "application/json" };
        if (options.apiKey) headers.authorization = `Bearer ${options.apiKey}`;
        const response = await fetch(`${base}/rerank`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            model: options.model,
            query,
            documents: items.map(rerankText),
            top_n: items.length,
          }),
          signal: controller.signal,
        });
        if (!response.ok) {
          console.warn(`[nova] rerank request failed: HTTP ${response.status}`);
          return undefined;
        }
        const payload = (await response.json()) as { results?: unknown; data?: unknown };
        const rows = Array.isArray(payload.results)
          ? payload.results
          : Array.isArray(payload.data)
            ? payload.data
            : undefined;
        if (!rows) {
          console.warn("[nova] rerank response has no results");
          return undefined;
        }
        const scores = new Map<string, number>();
        for (const raw of rows) {
          if (typeof raw !== "object" || raw === null) continue;
          const row = raw as RerankRow;
          const index = typeof row.index === "number" && Number.isInteger(row.index) ? row.index : undefined;
          const score = typeof row.relevance_score === "number"
            ? row.relevance_score
            : typeof row.score === "number"
              ? row.score
              : undefined;
          if (index === undefined || score === undefined || !Number.isFinite(score)) continue;
          const item = items[index];
          if (item) scores.set(item.id, score);
        }
        return scores.size > 0 ? scores : undefined;
      } catch (error) {
        console.warn("[nova] rerank request error", error instanceof Error ? error.message : error);
        return undefined;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
