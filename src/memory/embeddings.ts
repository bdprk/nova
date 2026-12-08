import { createHash } from "node:crypto";
import { searchTerms } from "./service.ts";

/**
 * An embedding provider turns text into a fixed-length numeric vector.
 *
 * Providers are optional and must fail soft: a memory search that cannot get
 * vectors still has to return keyword results. Implementations therefore
 * return `undefined` instead of throwing when the backend is unreachable.
 */
export type EmbeddingProvider = {
  readonly id: string;
  readonly dim: number;
  readonly kind: "lexical" | "semantic";
  embed(texts: readonly string[]): Promise<readonly (readonly number[])[] | undefined>;
};

const HASH_DIM = 256;

function hashBucket(term: string, dim: number): { index: number; sign: number } {
  const digest = createHash("sha1").update(term).digest();
  const index = digest.readUInt32BE(0) % dim;
  const sign = (digest[4] ?? 0) % 2 === 0 ? 1 : -1;
  return { index, sign };
}

function lexicalTerms(text: string): string[] {
  const terms: string[] = [];
  for (const term of searchTerms(text)) {
    terms.push(`w:${term}`);
    if (/^[a-z0-9_]+$/.test(term) && term.length >= 4) {
      for (let index = 0; index <= term.length - 3; index++) {
        terms.push(`c:${term.slice(index, index + 3)}`);
      }
    }
    if (/[\u3400-\u9fff]/.test(term)) {
      for (const char of term) terms.push(`u:${char}`);
    }
  }
  return terms;
}

function l2Normalize(vector: Float64Array): number[] {
  let norm = 0;
  for (const value of vector) norm += value * value;
  norm = Math.sqrt(norm);
  if (norm === 0) return Array.from(vector);
  const out = new Array<number>(vector.length);
  for (let index = 0; index < vector.length; index++) out[index] = (vector[index] ?? 0) / norm;
  return out;
}

/**
 * Offline feature-hashing provider. This is a lexical vector, not a semantic
 * embedding: it is stable across restarts, needs no model, and makes recall
 * tolerant of word order, partial matches, and small typos. It is the default
 * when the user enables vectors without configuring a remote model.
 */
export function createHashEmbeddingProvider(dim = HASH_DIM): EmbeddingProvider {
  return {
    id: `hash-${dim}`,
    dim,
    kind: "lexical",
    embed: async (texts) =>
      texts.map((text) => {
        const vector = new Float64Array(dim);
        for (const term of lexicalTerms(text)) {
          const { index, sign } = hashBucket(term, dim);
          vector[index] = (vector[index] ?? 0) + sign;
        }
        return l2Normalize(vector);
      }),
  };
}

export type RemoteEmbeddingOptions = {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly model: string;
  readonly dim: number;
  readonly timeoutMs?: number;
};

/**
 * OpenAI-compatible `/embeddings` provider. Only constructed when the user
 * explicitly configures a model, so the default install never touches the
 * network for memory. Returns `undefined` on any failure so ranking degrades
 * to keywords instead of breaking recall.
 */
export function createRemoteEmbeddingProvider(options: RemoteEmbeddingOptions): EmbeddingProvider {
  const base = options.baseUrl.replace(/\/+$/, "");
  const timeoutMs = options.timeoutMs ?? 8_000;
  return {
    id: `remote-${options.model}`,
    dim: options.dim,
    kind: "semantic",
    embed: async (texts) => {
      if (texts.length === 0) return [];
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const response = await fetch(`${base}/embeddings`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${options.apiKey}`,
          },
          body: JSON.stringify({ model: options.model, input: [...texts] }),
          signal: controller.signal,
        });
        if (!response.ok) {
          console.warn(`[aedot] embedding request failed: HTTP ${response.status}`);
          return undefined;
        }
        const payload = (await response.json()) as { data?: Array<{ embedding?: number[] }> };
        const rows = payload.data ?? [];
        if (rows.length !== texts.length) {
          console.warn("[aedot] embedding response length mismatch");
          return undefined;
        }
        const vectors: number[][] = [];
        for (const row of rows) {
          if (!Array.isArray(row.embedding) || row.embedding.length !== options.dim) {
            console.warn("[aedot] embedding response has unexpected dimensions");
            return undefined;
          }
          vectors.push(row.embedding);
        }
        return vectors;
      } catch (error) {
        console.warn("[aedot] embedding request error", error instanceof Error ? error.message : error);
        return undefined;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

export function cosineSimilarity(a: ArrayLike<number>, b: ArrayLike<number>): number {
  const length = Math.min(a.length, b.length);
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let index = 0; index < length; index++) {
    const left = a[index] ?? 0;
    const right = b[index] ?? 0;
    dot += left * right;
    normA += left * left;
    normB += right * right;
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / Math.sqrt(normA * normB);
}
