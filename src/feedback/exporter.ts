import type { FeedbackItem } from "./types.ts";

export type FeedbackExportConfig = {
  readonly url: string;
  readonly token?: string;
  readonly timeoutMs: number;
};

export type FeedbackExportUpdate =
  | { state: "sent"; version: number; attempts: number; at: number }
  | { state: "failed"; version: number; attempts: number; at: number; error: string };

export const FEEDBACK_EXPORT_QUEUE_LIMIT = 256;
const MAX_ATTEMPTS = 2;
const RETRY_DELAY_MS = 250;

function isLoopback(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return normalized === "127.0.0.1" || normalized === "localhost" || normalized === "::1";
}

/**
 * The sink is an operator-configured HTTPS endpoint. Plain HTTP is accepted
 * only for a loopback test sink, so a deployment cannot accidentally ship
 * feedback metadata over the network in clear text.
 */
export function parseFeedbackExportConfig(
  rawUrl: string | undefined,
  token: string | undefined,
  timeoutMs: number,
): FeedbackExportConfig | undefined {
  const value = rawUrl?.trim();
  if (!value) return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    console.warn("[nova] feedback export disabled: NOVA_FEEDBACK_EXPORT_URL is not a valid URL");
    return undefined;
  }
  if (url.username || url.password || url.search || url.hash) {
    console.warn("[nova] feedback export disabled: the URL must not carry credentials, query or fragment");
    return undefined;
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback(url.hostname))) {
    console.warn("[nova] feedback export disabled: use HTTPS, or HTTP on a loopback test sink");
    return undefined;
  }
  return { url: url.toString(), token: token?.trim() || undefined, timeoutMs };
}

function exportPayload(item: FeedbackItem): string {
  return JSON.stringify({
    schema: "nova.feedback.v1",
    id: item.id,
    traceId: item.traceId,
    conversationId: item.conversationId,
    entryId: item.entryId,
    ...(item.generationTaskId ? { generationTaskId: item.generationTaskId } : {}),
    value: item.value,
    score: item.value === "helpful" ? 1 : 0,
    version: item.version,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  });
}

function errorOf(error: unknown): string {
  if (error instanceof Error && error.name === "TimeoutError") return "timed out";
  return "network error";
}

/**
 * A bounded background queue for owner feedback.
 *
 * It sends metadata only: identifiers, the vote, its score and timestamps.
 * Prompts, answers, tool arguments and the owner's name never enter the
 * payload. A lost response is retried once; an accepted response is not
 * re-sent because the sink sees the feedback id plus version as an idempotency
 * key.
 */
export class FeedbackExporter {
  private readonly config: FeedbackExportConfig;
  private readonly onUpdate: (id: string, update: FeedbackExportUpdate) => Promise<void>;
  private readonly queue: Array<{ item: FeedbackItem; attempts: number }> = [];
  private draining = false;

  constructor(
    config: FeedbackExportConfig,
    onUpdate: (id: string, update: FeedbackExportUpdate) => Promise<void>,
  ) {
    this.config = config;
    this.onUpdate = onUpdate;
  }

  enqueue(item: FeedbackItem): void {
    if (this.queue.length >= FEEDBACK_EXPORT_QUEUE_LIMIT) {
      void this.update(item.id, {
        state: "failed",
        version: item.version,
        attempts: 0,
        at: Date.now(),
        error: "export queue is full",
      });
      return;
    }
    this.queue.push({ item, attempts: 0 });
    void this.drain();
  }

  private async update(id: string, update: FeedbackExportUpdate): Promise<void> {
    try {
      await this.onUpdate(id, update);
    } catch (error) {
      console.warn(`[nova] feedback export state was not recorded: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async drain(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.queue.length > 0) {
        const job = this.queue.shift();
        if (!job) break;
        const result = await this.send(job.item);
        job.attempts += 1;
        if (result.ok) {
          await this.update(job.item.id, {
            state: "sent",
            version: job.item.version,
            attempts: job.attempts,
            at: Date.now(),
          });
          continue;
        }
        if (result.retryable && job.attempts < MAX_ATTEMPTS) {
          this.queue.unshift(job);
          await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
          continue;
        }
        await this.update(job.item.id, {
          state: "failed",
          version: job.item.version,
          attempts: job.attempts,
          at: Date.now(),
          error: result.error,
        });
      }
    } finally {
      this.draining = false;
    }
  }

  private async send(item: FeedbackItem): Promise<{ ok: true } | { ok: false; retryable: boolean; error: string }> {
    try {
      const headers: Record<string, string> = {
        "content-type": "application/json",
        "idempotency-key": `${item.id}:${item.version}`,
      };
      if (this.config.token) headers.authorization = `Bearer ${this.config.token}`;
      const response = await fetch(this.config.url, {
        method: "POST",
        headers,
        body: exportPayload(item),
        signal: AbortSignal.timeout(this.config.timeoutMs),
      });
      if (response.ok) return { ok: true };
      return {
        ok: false,
        retryable: response.status >= 500 || response.status === 429,
        error: `HTTP ${response.status}`,
      };
    } catch (error) {
      return { ok: false, retryable: true, error: errorOf(error) };
    }
  }
}