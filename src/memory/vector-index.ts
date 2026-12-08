import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { cosineSimilarity, type EmbeddingProvider } from "./embeddings.ts";
import type { MemoryItem } from "./types.ts";

const BATCH = 32;
const MAX_VECTORS = 5_000;

export type VectorIndexStatus = {
  readonly enabled: boolean;
  readonly provider: string;
  readonly kind: "lexical" | "semantic";
  readonly dim: number;
  readonly indexed: number;
  readonly error?: string;
};

type Row = { id: string; hash: string; vector: Float32Array };

function contentHash(item: MemoryItem, providerId: string): string {
  const payload = `${providerId}\u0000${item.kind}\u0000${item.text}\u0000${item.tags.join("\u0001")}`;
  return createHash("sha1").update(payload).digest("hex");
}

function toBlob(vector: readonly number[]): Uint8Array {
  return new Uint8Array(Float32Array.from(vector).buffer);
}

function fromBlob(blob: Uint8Array): Float32Array {
  const copy = new Uint8Array(blob.byteLength);
  copy.set(blob);
  return new Float32Array(copy.buffer);
}

/**
 * A derived, disposable index of memory embeddings.
 *
 * The session document remains the source of truth; this store is a cache that
 * can be deleted at any time and rebuilt from `MemoryDoc`. Vectors live in a
 * separate SQLite file so the pi-durable schema is never touched, and the whole
 * set is held in memory because the product caps memory at a few thousand items
 * — brute-force cosine over 2,000 vectors is well under a millisecond, so no
 * vector extension is required.
 */
export class MemoryVectorIndex {
  readonly provider: EmbeddingProvider;
  private readonly path: string;
  private db: DatabaseSync | undefined;
  private rows = new Map<string, Row>();
  private failure: string | undefined;

  constructor(path: string, provider: EmbeddingProvider) {
    this.path = path;
    this.provider = provider;
  }

  open(): void {
    if (this.db) return;
    try {
      mkdirSync(dirname(this.path), { recursive: true });
      const db = new DatabaseSync(this.path);
      db.exec(
        `CREATE TABLE IF NOT EXISTS memory_vectors (
           id TEXT PRIMARY KEY,
           provider TEXT NOT NULL,
           hash TEXT NOT NULL,
           dim INTEGER NOT NULL,
           vector BLOB NOT NULL,
           updatedAt INTEGER NOT NULL
         )`,
      );
      db.prepare("DELETE FROM memory_vectors WHERE provider <> ?").run(this.provider.id);
      db.prepare("DELETE FROM memory_vectors WHERE dim <> ?").run(this.provider.dim);
      const statement = db.prepare("SELECT id, hash, vector FROM memory_vectors WHERE provider = ?");
      for (const raw of statement.all(this.provider.id) as Array<{ id: string; hash: string; vector: Uint8Array }>) {
        this.rows.set(raw.id, { id: raw.id, hash: raw.hash, vector: fromBlob(raw.vector) });
      }
      this.db = db;
      this.failure = undefined;
    } catch (error) {
      this.failure = error instanceof Error ? error.message : String(error);
      console.warn(`[aedot] memory vector index unavailable: ${this.failure}`);
      this.db = undefined;
    }
  }

  close(): void {
    try {
      this.db?.close();
    } catch {
      // Closing a broken handle must not block shutdown.
    }
    this.db = undefined;
    this.rows.clear();
  }

  get enabled(): boolean {
    return this.db !== undefined;
  }

  status(): VectorIndexStatus {
    return {
      enabled: this.db !== undefined,
      provider: this.provider.id,
      kind: this.provider.kind,
      dim: this.provider.dim,
      indexed: this.rows.size,
      ...(this.failure !== undefined ? { error: this.failure } : {}),
    };
  }

  /**
   * Bring the index in line with the current memory items. Missing or changed
   * items are embedded; vectors for deleted items are dropped. Never throws.
   */
  async sync(items: readonly MemoryItem[]): Promise<void> {
    if (!this.db) return;
    const live = items.slice(-MAX_VECTORS);
    const wanted = new Map<string, { item: MemoryItem; hash: string }>();
    for (const item of live) wanted.set(item.id, { item, hash: contentHash(item, this.provider.id) });

    let removed = false;
    for (const id of [...this.rows.keys()]) {
      if (!wanted.has(id)) {
        this.rows.delete(id);
        removed = true;
      }
    }
    if (removed) {
      try {
        const drop = this.db.prepare("DELETE FROM memory_vectors WHERE id = ?");
        for (const id of [...wanted.keys()]) {
          if (!this.rows.has(id)) drop.run(id);
        }
      } catch {
        // A failed delete only leaves a stale row; the next sync removes it.
      }
    }

    const stale = [...wanted.entries()].filter(([id, entry]) => this.rows.get(id)?.hash !== entry.hash);
    if (stale.length === 0) return;
    for (let offset = 0; offset < stale.length; offset += BATCH) {
      const batch = stale.slice(offset, offset + BATCH);
      const vectors = await this.provider.embed(batch.map(([, entry]) => this.embeddingText(entry.item)));
      if (!vectors) {
        this.failure = "embedding provider returned no vectors";
        return;
      }
      this.failure = undefined;
      try {
        const upsert = this.db.prepare(
          `INSERT INTO memory_vectors (id, provider, hash, dim, vector, updatedAt)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET provider = excluded.provider, hash = excluded.hash,
             dim = excluded.dim, vector = excluded.vector, updatedAt = excluded.updatedAt`,
        );
        batch.forEach(([id, entry], index) => {
          const vector = vectors[index];
          if (!vector) return;
          this.rows.set(id, { id, hash: entry.hash, vector: Float32Array.from(vector) });
          upsert.run(id, this.provider.id, entry.hash, this.provider.dim, toBlob(vector), Date.now());
        });
      } catch (error) {
        this.failure = error instanceof Error ? error.message : String(error);
        console.warn(`[aedot] could not persist memory vectors: ${this.failure}`);
        return;
      }
    }
  }

  /**
   * Cosine similarity for every indexed candidate, keyed by memory id. Returns
   * an empty map when the index is off or the query cannot be embedded.
   */
  async similarities(query: string, candidates: readonly MemoryItem[]): Promise<Map<string, number>> {
    const result = new Map<string, number>();
    if (!this.db || query.trim().length === 0 || candidates.length === 0) return result;
    const [vector] = (await this.provider.embed([query])) ?? [];
    if (!vector) return result;
    for (const item of candidates) {
      const row = this.rows.get(item.id);
      if (!row) continue;
      result.set(item.id, cosineSimilarity(vector, row.vector));
    }
    return result;
  }

  private embeddingText(item: MemoryItem): string {
    const tags = item.tags.length > 0 ? ` | ${item.tags.join(", ")}` : "";
    return `${item.kind}: ${item.text}${tags}`;
  }
}
