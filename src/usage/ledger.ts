import { defineDoc } from "@earendil-works/pi-durable";

/**
 * What started a model run.
 *
 * The cost of a run is only meaningful next to the reason it happened: a
 * heartbeat that quietly burns a cent every hour is a different problem from a
 * conversation the user typed. Every source is a durable task or a submission
 * that already exists, so this is a label on spend, not a new scheduler.
 */
export type UsageSource = "chat" | "channel" | "routine" | "reminder" | "handoff" | "brief";

/**
 * One model call group charged to one run.
 *
 * A run that used tools has several assistant messages; they are summed here so
 * the ledger answers "what did this turn cost", and `calls` keeps how many
 * requests that total came from.
 */
export type UsageEntry = {
  id: string;
  /** Run identity: the first and last entry ids of the run it charged. */
  runKey: string;
  conversationId: string;
  source: UsageSource;
  /** Present when a bot owned the turn; empty for the implicit default assistant. */
  botId?: string;
  /** Marker of the causing entry: handoff id, channel id, routine id. */
  ref?: string;
  /** The calling run of a delegated task, carried from its app.source entry. */
  callerRunId?: string;
  provider: string;
  modelId: string;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  costUsd: number;
  /** Wall-clock time from the run's first entry to its answer, when known. */
  latencyMs?: number;
  at: number;
};

export type UsageLedgerState = {
  items: UsageEntry[];
};

/** How many per-run records are kept in the account shard. */
export const MAX_USAGE_ENTRIES = 5_000;

/**
 * The per-run ledger beside pi-durable's own `pi.usage` counters.
 *
 * `pi.usage` is the authoritative session total, but it is a bucket per model
 * with no source, conversation or turn: it cannot answer "what did the nightly
 * brief cost". This document adds only the dimensions the product needs to
 * report on, and is capped so it never becomes a second copy of the transcript.
 */
export const UsageDoc = defineDoc<UsageLedgerState>({
  kind: "nova.usage",
  version: 1,
  scope: "session",
  initial: () => ({ items: [] }),
  checkpointWhen: () => false,
});

export type UsageSummary = {
  totals: {
    calls: number;
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    costUsd: number;
  };
  bySource: Array<{ source: UsageSource; calls: number; costUsd: number; totalTokens: number }>;
  byModel: Array<{ provider: string; modelId: string; calls: number; costUsd: number; totalTokens: number }>;
  /** Newest first, capped by the caller. */
  recent: UsageEntry[];
};

function emptyTotals() {
  return { calls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0 };
}

/**
 * Folds the ledger into the shape the usage panel renders.
 *
 * Pure: the caller decides how much history to pass, so a test can assert the
 * arithmetic without touching a database.
 */
export function summarizeUsage(items: readonly UsageEntry[], recentLimit = 50): UsageSummary {
  const totals = emptyTotals();
  const sources = new Map<UsageSource, { calls: number; costUsd: number; totalTokens: number }>();
  const models = new Map<string, { provider: string; modelId: string; calls: number; costUsd: number; totalTokens: number }>();

  for (const item of items) {
    totals.calls += item.calls;
    totals.inputTokens += item.inputTokens;
    totals.outputTokens += item.outputTokens;
    totals.totalTokens += item.totalTokens;
    totals.costUsd += item.costUsd;

    const source = sources.get(item.source) ?? { calls: 0, costUsd: 0, totalTokens: 0 };
    source.calls += item.calls;
    source.costUsd += item.costUsd;
    source.totalTokens += item.totalTokens;
    sources.set(item.source, source);

    const key = `${item.provider}/${item.modelId}`;
    const model = models.get(key) ?? {
      provider: item.provider,
      modelId: item.modelId,
      calls: 0,
      costUsd: 0,
      totalTokens: 0,
    };
    model.calls += item.calls;
    model.costUsd += item.costUsd;
    model.totalTokens += item.totalTokens;
    models.set(key, model);
  }

  const sorted = [...items].sort((a, b) => b.at - a.at);
  return {
    totals,
    bySource: [...sources.entries()]
      .map(([source, value]) => ({ source, ...value }))
      .sort((a, b) => b.costUsd - a.costUsd),
    byModel: [...models.values()].sort((a, b) => b.costUsd - a.costUsd),
    recent: sorted.slice(0, Math.max(0, recentLimit)),
  };
}