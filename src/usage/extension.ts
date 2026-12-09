import { defineExtension, defineTask, hook, GenerationTask, AssistantEntry } from "@earendil-works/pi-durable";
import type { AnyTask, HookTask } from "@earendil-works/pi-durable";
import type { ConversationId, EntryId, EntryRecord, JsonObject, RunSummary } from "@earendil-works/pi-durable";
import { AppSourceEntry, BotBindingsDoc, RoutineEntry } from "../docs.ts";
import { MAX_USAGE_ENTRIES, UsageDoc, type UsageEntry, type UsageSource } from "./ledger.ts";

/**
 * Which entry a run started from tells us why it happened.
 *
 * The ordinary case is a user submission (`pi.user`), so anything without a
 * marker is `chat`. Markers are entries that already exist for other reasons —
 * a routine run, a channel turn, a goal update — so this adds no new write
 * path to the transcript.
 */
function sourceOf(entries: readonly EntryRecord[]): UsageSource {
  for (const entry of entries) {
    if (entry.kind === RoutineEntry.kind) return "routine";
    if (entry.kind === AppSourceEntry.kind) {
      const data = entry.data as { source?: string } | undefined;
      const value = data?.source;
      if (value === "channel" || value === "handoff" || value === "brief" || value === "reminder") {
        return value;
      }
      if (value === "routine") return "routine";
    }
  }
  return "chat";
}

type UsageInput = {
  conversationId: number;
  firstEntryId: number;
  lastEntryId: number;
  source?: UsageSource;
};

type UsageCheckpoint = { phase: "record" };
type UsageResult = { recorded: boolean; costUsd: number };

function usageOf(message: { usage?: unknown }): {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
  cost: number;
} | undefined {
  const usage = message.usage as
    | {
        input?: number;
        output?: number;
        cacheRead?: number;
        cacheWrite?: number;
        totalTokens?: number;
        cost?: { total?: number };
      }
    | undefined;
  if (!usage) return undefined;
  return {
    input: Number(usage.input ?? 0),
    output: Number(usage.output ?? 0),
    cacheRead: Number(usage.cacheRead ?? 0),
    cacheWrite: Number(usage.cacheWrite ?? 0),
    total: Number(usage.totalTokens ?? Number(usage.input ?? 0) + Number(usage.output ?? 0)),
    cost: Number(usage.cost?.total ?? 0),
  };
}

/**
 * One durable record per finished run.
 *
 * It exists as a task rather than a direct document write because a hook runs
 * outside a commit and cannot write documents. The task is created by the
 * `afterRun` hook below, so a crash between the answer and the record asks the
 * hook again (an unfinished task re-runs), and the record commits exactly once.
 */
export const UsageTask = defineTask<UsageInput, UsageCheckpoint, UsageResult>({
  name: "nova.usage.record",
  version: 1,
  initial: () => ({ phase: "record" }),
  phases: {
    record: async (task, runtime, context) => {
      const input = task.input;
      const page = await runtime.entries(
        {
          minEntryId: input.firstEntryId as EntryId,
          maxEntryId: input.lastEntryId as EntryId,
          order: "ascending",
        },
        500,
        undefined,
        context,
      );

      let calls = 0;
      let inputTokens = 0;
      let outputTokens = 0;
      let cacheReadTokens = 0;
      let cacheWriteTokens = 0;
      let totalTokens = 0;
      let costUsd = 0;
      let provider = "";
      let modelId = "";
      const seen: EntryRecord[] = [];
      seen.push(...page.items);

      for (const entry of page.items) {
        if (entry.kind !== AssistantEntry.kind) continue;
        const message = entry.model?.[0] as { provider?: string; model?: string; usage?: unknown } | undefined;
        if (!message) continue;
        const usage = usageOf(message);
        if (!usage) continue;
        calls += 1;
        inputTokens += usage.input;
        outputTokens += usage.output;
        cacheReadTokens += usage.cacheRead;
        cacheWriteTokens += usage.cacheWrite;
        totalTokens += usage.total;
        costUsd += usage.cost;
        provider = message.provider ?? provider;
        modelId = message.model ?? modelId;
      }

      if (calls === 0) {
        await runtime.commit(
          () => ({ status: "terminal", outcome: { status: "completed", result: { recorded: false, costUsd: 0 } } }),
          context,
        );
        return;
      }

      const source = input.source ?? sourceOf(seen);
      // The app.source marker carries the handoff id and, for a delegated turn,
      // the calling run. Copy them onto the ledger row so "what did this task
      // cost" is a join rather than a second lookup.
      const origin = seen.find((entry) => entry.kind === AppSourceEntry.kind)?.data as
        | { ref?: string; callerRunId?: string }
        | undefined;
      const bindings = await runtime.snapshot(BotBindingsDoc, context);
      const botId = bindings?.items.find((item) => item.conversationId === String(input.conversationId))?.botId;
      const now = runtime.now();
      const record: UsageEntry = {
        id: `run-${input.firstEntryId}-${input.lastEntryId}`,
        runKey: `${input.firstEntryId}:${input.lastEntryId}`,
        conversationId: String(input.conversationId),
        source,
        ...(botId ? { botId } : {}),
        ...(origin?.ref ? { ref: origin.ref } : {}),
        ...(origin?.callerRunId ? { callerRunId: origin.callerRunId } : {}),
        provider,
        modelId,
        calls,
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        totalTokens,
        costUsd,
        at: now,
      };

      await runtime.commit(async (tx) => {
        const doc = await tx.doc(UsageDoc);
        if (!doc.items.some((item) => item.id === record.id)) {
          doc.items.unshift(record);
          if (doc.items.length > MAX_USAGE_ENTRIES) doc.items.length = MAX_USAGE_ENTRIES;
        }
        return {
          status: "terminal",
          outcome: { status: "completed", result: { recorded: true, costUsd } },
        };
      }, context);
      void now;
    },
  },
  abort: async (_task, runtime, context) => {
    await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
  },
});

/**
 * Charges every completed run to the ledger.
 *
 * `afterRun` fires once per answering run, whatever produced it: a typed chat,
 * a channel reply, a routine, or a delegated task. That is exactly the set the
 * product wants to report on, and it is one hook instead of a write sprinkled
 * through each caller.
 */
export const UsageExtension = defineExtension({
  name: "nova-usage",
  tasks: [UsageTask],
  hooks: [
    hook(GenerationTask, {
      afterRun: (run: RunSummary, api) => {
        const input: UsageInput = {
          conversationId: Number(api.conversationId),
          firstEntryId: Number(run.first),
          lastEntryId: Number(run.last),
        };
        // `hookTask` narrows the task by input type; the input here is built
        // from run ids, so the cast is the one place the shapes are joined.
        const task: HookTask = { task: UsageTask as unknown as AnyTask, input: input as JsonObject };
        return { tasks: [task] };
      },
    }),
  ],
});

/** Re-exported so callers do not need the durable import for one cast. */
export type { UsageEntry, UsageSource };
export type UsageConversationId = ConversationId;