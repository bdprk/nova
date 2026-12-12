import { createHash, randomUUID } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import {
  AssistantEntry,
  type ConversationId,
  type EntryId,
  type Harness,
} from "@earendil-works/pi-durable";
import { FeedbackDoc } from "../docs.ts";
import { NotFoundError } from "../errors.ts";
import { HttpError } from "../http.ts";
import type { EventLog } from "../observability/event-log.ts";
import { FeedbackExporter, type FeedbackExportConfig, type FeedbackExportUpdate } from "./exporter.ts";
import {
  MAX_FEEDBACK_ITEMS,
  type FeedbackInput,
  type FeedbackItem,
  type FeedbackValue,
} from "./types.ts";

type FeedbackServiceOptions = {
  readonly harness: Harness;
  readonly context: Context;
  readonly namespace: string;
  readonly events?: EventLog;
  readonly exportConfig?: FeedbackExportConfig;
};

const VALUES: readonly FeedbackValue[] = ["helpful", "not_helpful"];

function traceIdFor(namespace: string, conversationId: number, entryId: number, taskId?: string): string {
  const seed = taskId ? `${namespace}:${conversationId}:task:${taskId}` : `${namespace}:${conversationId}:entry:${entryId}`;
  return createHash("sha256").update(seed).digest("hex").slice(0, 32);
}

function exportState(enabled: boolean): FeedbackItem["export"] {
  return enabled ? { state: "pending", attempts: 0 } : { state: "disabled" };
}

function cloneExport(state: FeedbackItem["export"]): FeedbackItem["export"] {
  switch (state.state) {
    case "disabled":
      return { state: "disabled" };
    case "pending":
      return { state: "pending", attempts: state.attempts };
    case "sent":
      return { state: "sent", attempts: state.attempts, at: state.at };
    case "failed":
      return { state: "failed", attempts: state.attempts, at: state.at, error: state.error };
  }
}

function cloneFeedback(item: FeedbackItem): FeedbackItem {
  return { ...item, export: cloneExport(item.export) };
}

/**
 * Owner feedback on one assistant message.
 *
 * The service owns the three rules the transcript cannot: a vote targets a
 * committed assistant entry, a retry with the same request id returns the
 * original row, and an update must name the version it read. The last rule is
 * what keeps two browser tabs from silently replacing each other's vote.
 */
export class FeedbackService {
  private readonly harness: Harness;
  private readonly context: Context;
  private readonly namespace: string;
  private readonly events?: EventLog;
  private readonly exporter?: FeedbackExporter;

  constructor(options: FeedbackServiceOptions) {
    this.harness = options.harness;
    this.context = options.context;
    this.namespace = options.namespace;
    this.events = options.events;
    this.exporter = options.exportConfig
      ? new FeedbackExporter(options.exportConfig, (id, update) => this.recordExport(id, update))
      : undefined;
  }

  get enabled(): boolean {
    return this.exporter !== undefined;
  }

  async list(conversationId: number, limit = 1_000): Promise<FeedbackItem[]> {
    const state = await this.harness.snapshot(FeedbackDoc, this.context);
    return (state?.items ?? [])
      .filter((item) => item.conversationId === String(conversationId))
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, Math.max(1, Math.min(5_000, Math.floor(limit))))
      .map((item) => cloneFeedback(item));
  }

  async listAll(limit = 5_000): Promise<FeedbackItem[]> {
    const state = await this.harness.snapshot(FeedbackDoc, this.context);
    return (state?.items ?? [])
      .slice()
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, Math.max(1, Math.min(10_000, Math.floor(limit))))
      .map((item) => cloneFeedback(item));
  }

  async counts(): Promise<{ enabled: boolean; pending: number; sent: number; failed: number; disabled: number }> {
    const state = await this.harness.snapshot(FeedbackDoc, this.context);
    const items = state?.items ?? [];
    const count = (value: FeedbackItem["export"]["state"]) => items.filter((item) => item.export.state === value).length;
    return {
      enabled: this.enabled,
      pending: count("pending"),
      sent: count("sent"),
      failed: count("failed"),
      disabled: count("disabled"),
    };
  }

  async set(input: FeedbackInput): Promise<FeedbackItem> {
    if (!VALUES.includes(input.value)) throw new HttpError(400, `value must be one of ${VALUES.join(", ")}`);
    if (!Number.isInteger(input.conversationId) || input.conversationId <= 0) {
      throw new NotFoundError("Unknown conversation");
    }
    if (!Number.isInteger(input.entryId) || input.entryId <= 0) {
      throw new HttpError(400, "entryId must be a positive integer");
    }
    const requestId = input.requestId?.trim() || randomUUID();
    if (requestId.length > 200) throw new HttpError(400, "requestId is too long");
    if (input.expectedVersion !== undefined && (!Number.isInteger(input.expectedVersion) || input.expectedVersion < 0)) {
      throw new HttpError(400, "expectedVersion must be a non-negative integer");
    }

    const conversationId = input.conversationId as ConversationId;
    const conv = await this.harness.conversation(conversationId, this.context);
    if (!conv) throw new NotFoundError("Unknown conversation");
    const page = await conv.entries(
      {
        minEntryId: input.entryId as EntryId,
        maxEntryId: input.entryId as EntryId,
        order: "ascending",
      },
      1,
      undefined,
      this.context,
    );
    const entry = page.items[0];
    if (!entry || entry.kind !== AssistantEntry.kind || entry.model === undefined) {
      throw new HttpError(400, "Feedback targets a committed assistant message");
    }

    const now = Date.now();
    const taskId = entry.byTaskId !== undefined ? String(entry.byTaskId) : undefined;
    const traceId = traceIdFor(this.namespace, input.conversationId, input.entryId, taskId);
    const result = await this.harness.commit(
      async (tx) => {
        const doc = await tx.doc(FeedbackDoc);
        const existing = doc.items.find(
          (item) => item.conversationId === String(input.conversationId) && item.entryId === input.entryId,
        );
        if (existing) {
          if (existing.requestId === requestId) {
            if (existing.value !== input.value) {
              throw new HttpError(409, "requestId was already used for another value");
            }
            return { item: cloneFeedback(existing), created: false, changed: false };
          }
          if (input.expectedVersion !== undefined && input.expectedVersion !== existing.version) {
            throw new HttpError(409, `feedback is at version ${existing.version}, not ${input.expectedVersion}`);
          }
          if (existing.value === input.value) {
            return { item: cloneFeedback(existing), created: false, changed: false };
          }
          existing.value = input.value;
          existing.requestId = requestId;
          existing.version += 1;
          existing.updatedAt = now;
          existing.export = exportState(this.enabled);
          return { item: cloneFeedback(existing), created: false, changed: true };
        }

        if (input.expectedVersion !== undefined && input.expectedVersion !== 0) {
          throw new HttpError(409, "new feedback starts at version 0");
        }
        if (doc.items.length >= MAX_FEEDBACK_ITEMS) {
          throw new HttpError(409, "feedback store is full");
        }
        const item: FeedbackItem = {
          id: randomUUID(),
          conversationId: String(input.conversationId),
          entryId: input.entryId,
          value: input.value,
          requestId,
          version: 1,
          createdAt: now,
          updatedAt: now,
          ...(taskId ? { generationTaskId: taskId } : {}),
          traceId,
          export: exportState(this.enabled),
        };
        doc.items.unshift(item);
        return { item: cloneFeedback(item), created: true, changed: true };
      },
      this.context,
    );

    if (result.created || result.changed) {
      this.events?.log("feedback.recorded", {
        id: result.item.id,
        conversationId: result.item.conversationId,
        entryId: result.item.entryId,
        value: result.item.value,
        version: result.item.version,
      });
      if (this.exporter && result.item.export.state === "pending") this.exporter.enqueue(result.item);
    }
    return result.item;
  }

  async resumePending(): Promise<void> {
    if (!this.exporter) return;
    const state = await this.harness.snapshot(FeedbackDoc, this.context);
    for (const item of state?.items ?? []) {
      if (item.export.state === "pending") this.exporter.enqueue(cloneFeedback(item));
    }
  }

  async retryFailed(): Promise<number> {
    if (!this.exporter) return 0;
    const items = await this.harness.commit(
      async (tx) => {
        const doc = await tx.doc(FeedbackDoc);
        const pending: FeedbackItem[] = [];
        for (const item of doc.items) {
          if (item.export.state !== "failed" && item.export.state !== "pending") continue;
          item.export = { state: "pending", attempts: 0 };
          pending.push(cloneFeedback(item));
        }
        return pending;
      },
      this.context,
    );
    for (const item of items) this.exporter.enqueue(item);
    return items.length;
  }

  private async recordExport(id: string, update: FeedbackExportUpdate): Promise<void> {
    await this.harness.commit(
      async (tx) => {
        const doc = await tx.doc(FeedbackDoc);
        const item = doc.items.find((candidate) => candidate.id === id);
        if (!item || item.version !== update.version) return;
        item.export =
          update.state === "sent"
            ? { state: "sent", attempts: update.attempts, at: update.at }
            : { state: "failed", attempts: update.attempts, at: update.at, error: update.error };
      },
      this.context,
    );
    this.events?.log("feedback.export", { id, state: update.state, version: update.version });
  }
}