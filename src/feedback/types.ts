export type FeedbackValue = "helpful" | "not_helpful";

export type FeedbackExportState =
  | { state: "disabled" }
  | { state: "pending"; attempts: number }
  | { state: "sent"; attempts: number; at: number }
  | { state: "failed"; attempts: number; at: number; error: string };

/**
 * One owner decision on one assistant message.
 *
 * `version` is the optimistic concurrency token: a client sends the version it
 * last read, so two tabs cannot silently overwrite each other. `requestId`
 * makes a retry after a lost response return the original row instead of
 * creating a second vote.
 */
export type FeedbackItem = {
  id: string;
  conversationId: string;
  entryId: number;
  value: FeedbackValue;
  requestId: string;
  version: number;
  createdAt: number;
  updatedAt: number;
  /** The durable generation task that produced the message, when the runtime recorded one. */
  generationTaskId?: string;
  /**
   * A stable local identity for the generation, derived from the account
   * shard, conversation and task. It is the value an external sink receives as
   * `traceId`; no prompt or answer text is part of it.
   */
  traceId: string;
  export: FeedbackExportState;
};

export type FeedbackState = {
  items: FeedbackItem[];
};

export type FeedbackInput = {
  conversationId: number;
  entryId: number;
  value: FeedbackValue;
  requestId?: string;
  expectedVersion?: number;
};

/** Feedback counts as one row per assistant message, so this is an audit cap, not a page size. */
export const MAX_FEEDBACK_ITEMS = 10_000;