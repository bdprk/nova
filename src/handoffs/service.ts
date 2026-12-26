import { randomUUID } from "node:crypto";
import type { ConversationId, Harness } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import {
  AppSourceEntry,
  BotBindingsDoc,
  BotSessionsDoc,
  ChatsDoc,
  HandoffEntry,
  HandoffsDoc,
  type ChatMeta,
  type HandoffItem,
} from "../docs.ts";
import { HttpError } from "../http.ts";
import { NotFoundError } from "../errors.ts";
import { checkHandoff, resolveCallerGrant } from "./rules.ts";

/**
 * Handoff runtime: the part of delegation that durably exists.
 *
 * The rules live in `rules.ts`; this module owns the mechanics the rules assume:
 * a bot session per bot, a queue in front of each session, an audit row per
 * request, and the two safety valves the feature cannot work without —
 * cancellation that reaches the receiver, and a grant the receiver cannot widen.
 *
 * The queue is the concurrency answer: two conversations asking one bot are
 * served one at a time, so a receiver never sees interleaved tasks it did not
 * start. Jobs are awaited in order and never dropped.
 */

/** Identity of this process; rows from another one are stale on read. */
export const PROCESS_BOOT_ID = randomUUID();

export type HandoffPort = {
  readonly harness: Harness;
  readonly context: Context;
  /** Bots, for resolving a receiver by name and for the session's own model. */
  readonly bots: {
    bots(): Promise<Array<{ id: string; name: string; delegate?: boolean; delegateTools?: string[] }>>;
    requireBot(id: string): Promise<{
      id: string;
      name: string;
      description: string;
      provider?: string;
      modelId?: string;
    } | undefined>;
  };
  /** The group this conversation belongs to, when it is a group chat. */
  readonly groupOf?: (conversationId: string) => Promise<string | undefined>;
  /** Model catalog defaults for a bot without its own model. */
  readonly setup: {
    providerId: string;
    modelId: string;
    thinkingLevel?: string;
    /** Effective level for a bot's own model, clamped to what that model accepts. */
    resolveThinkingLevel?: (provider: string, modelId: string) => string | undefined;
  };
  /** Optional audit log; absent in a bare harness test. */
  readonly events?: { log(event: string, fields?: Record<string, unknown>): void };
};

export type HandoffResult = {
  status: "done" | "failed" | "cancelled";
  summary: string;
  evidence: string;
  answerEntryId: number;
  /** Tokens the receiver spent, when its answer carried usage. */
  totalTokens?: number;
  /** Cost the receiver reported, when its answer carried usage. */
  costUsd?: number;
  error?: string;
};

/** A hard stop so one stuck receiver cannot pin the caller's turn forever. */
export function handoffTimeoutMs(): number {
  const raw = Number(process.env.NOVA_HANDOFF_TIMEOUT_MS ?? "");
  return Number.isFinite(raw) && raw >= 5_000 && raw <= 3_600_000 ? raw : 10 * 60_000;
}

/** The receiver's spend above this is reported as a budget failure. */
export function handoffTokenBudget(): number {
  const raw = Number(process.env.NOVA_HANDOFF_MAX_TOKENS ?? "");
  return Number.isFinite(raw) && raw >= 1_000 && raw <= 1_000_000 ? raw : 24_000;
}

export class HandoffService {
  /** botId → its durable session conversation id. */
  private sessions = new Map<string, number>();
  /** receiverConversationId → the grant of its running turn; guard reads this. */
  private activeGrants = new Map<number, string[]>();
  /** botId → jobs waiting for that session; only one runs at a time. */
  private queues = new Map<string, Array<() => Promise<HandoffResult>>>();
  /** True once this process has settled rows left by a previous one. */
  private staledChecked = false;

  constructor(private readonly port: HandoffPort) {}

  /**
   * The grant of the delegated task running in a conversation, when one is.
   *
   * The guard asks this on every tool call in a receiver session, so a tool the
   * caller did not grant is blocked there rather than merely mentioned in the
   * prompt. Undefined means "not a delegated turn"; policy alone applies.
   *
   * The map is hot state, not persistence: a running turn exists only in this
   * process, and an exit mid-turn settles the row as cancelled on the caller's
   * side. Reading the document here would mean a snapshot per tool call.
   */
  grantFor(conversationId: number): string[] | undefined {
    return this.activeGrants.get(conversationId);
  }

  /** Lists handoffs, newest first, for the transcript card and the audit view. */
  async list(): Promise<HandoffItem[]> {
    // A read is the first safe moment to settle rows a dead process left
    // running: later in boot, after the storage is resumed. It runs once per
    // process, and `reconcileStale` only touches rows whose `bootId` is not
    // this process, so a live turn of this process is never settled by a read.
    if (!this.staledChecked) {
      this.staledChecked = true;
      await this.reconcileStale().catch((error) => {
        console.warn(`[nova] handoff reconcile failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    }
    const state = await this.port.harness.snapshot(HandoffsDoc, this.port.context) as
      | { items: HandoffItem[] }
      | undefined;
    const rows = state?.items ?? [];
    return [...rows].sort((a, b) => b.createdAt - a.createdAt);
  }

  /**
   * The receiver's own session, created once and reused.
   *
   * A session is what makes a handoff a conversation rather than a scratch call:
   * the receiver keeps its context across tasks, and its history is auditable.
   * Creating it lazily means an account that never delegates never pays for
   * the conversations.
   */
  async sessionFor(botId: string, groupId?: string): Promise<number> {
    const key = groupId ? `${botId}::${groupId}` : botId;
    const known = this.sessions.get(key);
    if (known !== undefined) return known;
    const bot = await this.port.bots.requireBot(botId);
    if (!bot) throw new NotFoundError("Unknown bot");
    const provider = bot.provider ?? this.port.setup.providerId;
    const modelId = bot.modelId ?? this.port.setup.modelId;
    const thinkingLevel = this.port.setup.resolveThinkingLevel?.(provider, modelId) ?? this.port.setup.thinkingLevel;
    // The map is a process cache; the document is the truth. Reusing the
    // recorded session after a restart is what makes a bot's history durable
    // rather than recreated on every boot.
    const savedState = await this.port.harness.snapshot(BotSessionsDoc, this.port.context) as
      | { items: Array<{ botId: string; groupId?: string; conversationId: string }> }
      | undefined;
    const saved = savedState?.items.find(
      (item) => item.botId === botId && (item.groupId ?? "") === (groupId ?? ""),
    );
    if (saved) {
      const id = Number(saved.conversationId);
      const handle = await this.port.harness.conversation(id as ConversationId, this.port.context).catch(() => undefined);
      if (handle) {
        this.sessions.set(key, id);
        // A bot's model is part of its identity: when the owner changes it, the
        // existing session must run on the new model on the next ask, not only
        // a session created after the change.
        const current = typeof handle.agent === "function"
          ? await handle.agent(this.port.context).catch(() => undefined)
          : undefined;
        const modelChanged = current?.model?.provider !== provider || current?.model?.modelId !== modelId;
        const levelChanged = thinkingLevel !== undefined && current?.thinkingLevel !== thinkingLevel;
        if (
          handle.configure &&
          (modelChanged || levelChanged)
        ) {
          await handle
            .configure(
              {
                model: { provider, modelId },
                ...(thinkingLevel !== undefined ? { thinkingLevel: thinkingLevel as never } : {}),
              },
              this.port.context,
            )
            .catch(() => undefined);
        }
        await this.ensureSessionMeta(id, bot.id, bot.name, groupId);
        return id;
      }
    }
    const created = await this.port.harness.createConversation(
      {
        ownership: { kind: "ownerless" },
        agent: {
          model: { provider, modelId },
          ...(thinkingLevel !== undefined ? { thinkingLevel: thinkingLevel as never } : {}),
        },
      },
      this.port.context,
    );
    const id = Number(created.id);
    this.sessions.set(key, id);
    await this.ensureSessionMeta(id, bot.id, bot.name, groupId);
    await this.port.harness.commit(async (tx) => {
      const doc = await tx.doc(BotSessionsDoc);
      // Replace only this bot's slot in the same group context: the direct
      // session and a group session are different histories.
      doc.items = doc.items.filter((item) => item.botId !== botId || (item.groupId ?? "") !== (groupId ?? ""));
      doc.items.push({
        botId,
        ...(groupId ? { groupId } : {}),
        conversationId: String(id),
        updatedAt: Date.now(),
      });
    }, this.port.context);
    return id;
  }

  /** Mark a receiver session as machinery, not a chat the rail should show. */
  private async ensureSessionMeta(conversationId: number, botId: string, botName: string, groupId?: string): Promise<void> {
    await this.port.harness.commit(async (tx) => {
      const chats = await tx.doc(ChatsDoc);
      const existing = chats.items.find((item) => item.id === String(conversationId));
      if (existing) {
        existing.internal = true;
        existing.updatedAt = Date.now();
      } else {
        const now = Date.now();
        const meta: ChatMeta = {
          id: String(conversationId),
          title: groupId ? `${botName} · 群内会话` : `${botName} · 委托会话`,
          createdAt: now,
          updatedAt: now,
          archived: false,
          internal: true,
        };
        chats.items.push(meta);
      }
      // Without this binding the receiver runs as the default assistant: its
      // persona, name and delegation capability would all be the wrong one.
      const bindings = await tx.doc(BotBindingsDoc);
      bindings.items = bindings.items.filter((item) => item.conversationId !== String(conversationId));
      bindings.items.push({
        conversationId: String(conversationId),
        botId,
        updatedAt: Date.now(),
      });
    }, this.port.context);
  }

  /**
   * Asks another bot and waits for its answer.
   *
   * Returns `summary` plus `evidence` (the answer's opening lines and its entry
   * id), never the child transcript: the caller needs the conclusion, not a
   * copy of another conversation. The caller's conversation gets an
   * `app.handoff` card for the whole lifecycle, running → done/failed.
   */
  async ask(request: {
    fromBotId: string;
    fromConversationId: number;
    receiverName: string;
    instruction: string;
    expectedOutput?: string;
    tools?: string[];
    depth?: number;
    /** The caller run, for joining spend back to the turn that asked. */
    callerRunId?: string;
  }): Promise<HandoffResult> {
    const bots = await this.port.bots.bots();
    const receiver = bots.find(
      (bot) => bot.name.toLowerCase() === request.receiverName.trim().toLowerCase(),
    );
    if (!receiver) throw new HttpError(400, `No bot named "${request.receiverName}" in this account.`);
    const recent = await this.list();
    const runningHere = recent.filter(
      (item) => item.fromConversationId === String(request.fromConversationId) && item.status === "running",
    ).length;
    // A turn that decomposes ad infinitum is the mature-solution failure mode:
    // cap how many tasks one run may hand off, finishing or running alike.
    const askedFromRun = request.callerRunId
      ? recent.filter((item) => item.callerRunId === request.callerRunId).length
      : 0;
    // Depth is inherited from the running handoff that owns this session, not
    // taken from the model. Otherwise a receiver could type `depth: 1` and
    // recurse past the cap forever.
    const depth = await this.depthFor(request.fromConversationId);
    const verdict = checkHandoff({
      callerBotId: request.fromBotId,
      callerDelegateEnabled: true,
      receiverBotId: receiver.id,
      sameBot: receiver.id === request.fromBotId,
      depth,
      runningFromCaller: runningHere,
      askedFromRun,
    });
    if (!verdict.ok) throw new HttpError(400, verdict.error);

    const caller = bots.find((bot) => bot.id === request.fromBotId);
    const resolved = resolveCallerGrant(request.tools, caller?.delegateTools ?? []);
    if (resolved.refused.length > 0) {
      throw new HttpError(
        400,
        `This bot may not ask for: ${resolved.refused.join(", ")}. Add it to the bot's delegate tools first.`,
      );
    }
    const granted = resolved.granted;
    const handoffId = randomUUID();
    const callerName = caller?.name ?? request.fromBotId;
    const groupId = await this.port.groupOf?.(String(request.fromConversationId));
    const receiverConversationId = await this.sessionFor(receiver.id, groupId);
    const row: HandoffItem = {
      id: handoffId,
      fromConversationId: String(request.fromConversationId),
      fromBotId: request.fromBotId,
      fromBotName: callerName,
      toBotId: receiver.id,
      toBotName: receiver.name,
      toConversationId: String(receiverConversationId),
      instruction: request.instruction,
      expectedOutput: request.expectedOutput ?? "",
      grantedTools: granted,
      depth,
      ...(request.callerRunId ? { callerRunId: request.callerRunId } : {}),
      bootId: PROCESS_BOOT_ID,
      status: "running",
      createdAt: Date.now(),
    };
    await this.port.harness.commit(async (tx) => {
      const doc = await tx.doc(HandoffsDoc);
      doc.items.push(row);
    }, this.port.context);
    await this.writeCard(request.fromConversationId, {
      id: handoffId,
      from: callerName,
      to: receiver.name,
      status: "running",
      toConversationId: String(receiverConversationId),
    });

    // The queue key is bot × group: two groups asking the same bot must run
    // serially, but a direct chat and a group session are different histories.
    const queueKey = groupId ? `${receiver.id}::${groupId}` : receiver.id;
    const result = await this.enqueue(queueKey, () =>
      this.run(row, granted, receiverConversationId, request),
    );
    let wroteSettle = false;
    let durationMs: number | undefined;
    await this.port.harness.commit(async (tx) => {
      const doc = await tx.doc(HandoffsDoc);
      const saved = doc.items.find((candidate) => candidate.id === handoffId);
      // A cancellation that raced the receiver's own failure wins: the owner
      // already said "stop", and the audit should not claim the task failed.
      if (saved && saved.status === "running") {
        const finishedAt = Date.now();
        durationMs = finishedAt - saved.createdAt;
        saved.status = result.status;
        saved.resultSummary = result.summary;
        saved.answerEntryId = result.answerEntryId;
        saved.error = result.error;
        saved.totalTokens = result.totalTokens;
        saved.costUsd = result.costUsd;
        saved.durationMs = durationMs;
        saved.finishedAt = finishedAt;
        wroteSettle = true;
      }
    }, this.port.context);
    // If cancellation won the race, the card already says cancelled; a second
    // "failed" card would relabel a decision the owner made.
    if (wroteSettle) {
      await this.writeCard(request.fromConversationId, {
        id: handoffId,
        from: callerName,
        to: receiver.name,
        status: result.status,
        toConversationId: String(receiverConversationId),
        ...(result.summary ? { summary: result.summary } : {}),
        ...(result.error ? { summary: result.error } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(result.totalTokens !== undefined ? { totalTokens: result.totalTokens } : {}),
        ...(result.costUsd !== undefined ? { costUsd: result.costUsd } : {}),
      });
    }
    this.port.events?.log("handoff.settled", {
      handoffId,
      status: result.status,
      toBotId: receiver.id,
    });
    return result;
  }

  /**
   * How deep a new request from this conversation is.
   *
   * A conversation that is itself a running receiver session is one hop deep;
   * its own asks are the next hop. A direct chat is depth 1. The model never
   * supplies this value.
   */
  private async depthFor(fromConversationId: number): Promise<number> {
    const items = await this.list();
    const parent = items.find(
      (item) => item.toConversationId === String(fromConversationId) && item.status === "running",
    );
    return parent ? parent.depth + 1 : 1;
  }

  /** Runs one delegated turn inside the receiver's session. */
  private async run(
    row: HandoffItem,
    granted: string[],
    receiverConversationId: number,
    request: { fromBotId: string; instruction: string; expectedOutput?: string },
  ): Promise<HandoffResult> {
    const handle = await this.port.harness.conversation(receiverConversationId as ConversationId, this.port.context);
    if (!handle) return failed("receiver session missing");
    const instruction = [
      `You were asked by ${row.fromBotId} to complete one task.`,
      `Instruction: ${request.instruction}`,
      request.expectedOutput ? `Expected: ${request.expectedOutput}` : "",
      "Answer in at most 800 characters; the caller receives a summary, not your transcript.",
      `You may use only these tools: ${granted.join(", ") || "(the read-only defaults)"}. Anything else is refused.`,
    ]
      .filter((line) => line.length > 0)
      .join("\n");
    this.activeGrants.set(receiverConversationId, granted);
    const submission = await handle.submit(
      {
        type: "input",
        content: instruction,
        requestId: `handoff-${row.id}`,
        entry: {
          kind: AppSourceEntry.kind,
          data: {
            source: "handoff",
            ref: row.id,
            actor: row.fromBotId,
            ...(row.callerRunId ? { callerRunId: row.callerRunId } : {}),
          },
        },
      },
      this.port.context,
    );
    try {
      // The budget is a wall-clock stop, not an inactivity timer: a receiver
      // parked on an approval is still inside its turn, and the approval may
      // legitimately take longer than a model call. Ten minutes is the default
      // and NOVA_HANDOFF_TIMEOUT_MS can widen it for long research tasks.
      //
      // `submission.wait` does not observe AbortSignal, so the deadline is a
      // race: when it wins, the receiver is aborted and the caller stops
      // immediately instead of inheriting an unbounded wait.
      const budgetMs = handoffTimeoutMs();
      const timedOut = { timedOut: true } as const;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<typeof timedOut>((resolve) => {
        timer = setTimeout(() => resolve(timedOut), budgetMs);
      });
      const settled = await Promise.race([submission.wait(this.port.context), deadline]);
      if (timer) clearTimeout(timer);
      if ("timedOut" in settled) {
        await handle.abort(this.port.context).catch(() => undefined);
        return failed(`time budget exceeded after ${budgetMs}ms`);
      }
      if (settled.status !== "done" || settled.type !== "input") {
        return failed(`receiver did not answer: ${settled.status}`);
      }
      const entry = await handle.commit((tx) => tx.entry(settled.answer), this.port.context);
      const message = entry?.model?.[0];
      const answer = textOf(message?.content);
      const usage = (message as {
        usage?: { totalTokens?: number; cost?: { total?: number } };
      } | undefined)?.usage;
      const totalTokens = Number(usage?.totalTokens ?? 0);
      const costUsd = Number(usage?.cost?.total ?? 0);
      const summary = answer.length > 0 ? answer.slice(0, 400) : "(empty answer)";
      const evidence = answer.length > 0 ? answer.slice(0, 200) : "";
      if (totalTokens > handoffTokenBudget()) {
        return {
          status: "failed",
          summary,
          evidence,
          answerEntryId: Number(entry?.id ?? 0),
          totalTokens,
          costUsd,
          error: `token budget exceeded: ${totalTokens} > ${handoffTokenBudget()}`,
        };
      }
      return { status: "done", summary, evidence, answerEntryId: Number(entry?.id ?? 0), totalTokens, costUsd };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        ...failed(message),
        // A timeout is a budget outcome, not a crash; name it so the card says
        // the truth rather than "aborted".
        ...(message.toLowerCase().includes("timeout") || message.toLowerCase().includes("aborted")
          ? { error: `time budget exceeded after ${handoffTimeoutMs()}ms` }
          : {}),
      };
    } finally {
      // The guard reads this map on every tool call in the receiver session;
      // clearing it here is what makes the grant end with the turn.
      this.activeGrants.delete(receiverConversationId);
    }
  }

  /**
   * Serialises jobs per receiver.
   *
   * Two conversations asking one bot are served one at a time; the second waits
   * here rather than interleaving its task into the receiver's context. The
   * queue lives in memory for the host's lifetime, so a restart simply re-runs
   * the still-`running` rows on the next ask — the audit row is the truth, this
   * map is the order.
   */
  private enqueue(botId: string, job: () => Promise<HandoffResult>): Promise<HandoffResult> {
    const queue = this.queues.get(botId) ?? [];
    this.queues.set(botId, queue);
    return new Promise<HandoffResult>((resolve) => {
      const run = async (): Promise<void> => {
        try {
          resolve(await job());
        } catch (error) {
          resolve(failed(error instanceof Error ? error.message : String(error)));
        } finally {
          void this.startNext(botId);
        }
      };
      queue.push(async () => {
        await run();
        return undefined as unknown as HandoffResult;
      });
      void this.startNext(botId);
    });
  }

  private startNext(botId: string): void {
    const queue = this.queues.get(botId);
    if (!queue || queue.length === 0) return;
    const [next, ...rest] = queue;
    // An emptied queue should leave no empty map entry behind; a bot that is
    // asked again simply starts a fresh queue.
    if (rest.length === 0) this.queues.delete(botId);
    else this.queues.set(botId, rest);
    void next();
  }

  /**
   * Cancellation reaches the receiver, and the receiver's own receivers.
   *
   * The caller's conversation was aborted, so the whole chain it started is
   * orphaned: a depth-two task running inside a depth-one receiver is just as
   * unread as the first hop. Each row is marked cancelled *before* its receiver
   * is aborted, so the aborted turn's later failure cannot overwrite the owner's
   * decision; the walk then continues into that receiver's session.
   */
  async cancelForCaller(fromConversationId: string): Promise<void> {
    await this.cancelChain(fromConversationId, new Set());
  }

  private async cancelChain(origin: string, visited: Set<string>): Promise<void> {
    const items = await this.list();
    const targets = items.filter(
      (item) => item.fromConversationId === origin && item.status === "running",
    );
    for (const item of targets) {
      if (visited.has(item.id)) continue;
      visited.add(item.id);
      await this.port.harness.commit(async (tx) => {
        const doc = await tx.doc(HandoffsDoc);
        const row = doc.items.find((candidate) => candidate.id === item.id);
        if (row && row.status === "running") {
          row.status = "cancelled";
          row.finishedAt = Date.now();
        }
      }, this.port.context);
      await this.writeCard(Number(origin), {
        id: item.id,
        from: item.fromBotName ?? item.fromBotId,
        to: item.toBotName ?? item.toBotId,
        status: "cancelled",
        toConversationId: item.toConversationId,
      });
      const handle = await this.port.harness.conversation(
        Number(item.toConversationId) as ConversationId,
        this.port.context,
      );
      await handle?.abort(this.port.context).catch(() => undefined);
      await this.cancelChain(item.toConversationId, visited);
    }
  }

  /**
   * Settles rows a previous process left running.
   *
   * A crash loses the in-memory queue and the caller's HTTP wait, so those rows
   * would otherwise stay `running` forever — counting against fan-out and
   * telling the next session a task is still in flight. There is no process
   * that could finish them, so the honest state is `failed` with the reason.
   */
  async reconcileStale(options: { aborts?: boolean } = {}): Promise<number> {
    const staled: HandoffItem[] = [];
    await this.port.harness.commit(async (tx) => {
      const doc = await tx.doc(HandoffsDoc);
      const now = Date.now();
      for (const row of doc.items) {
        if (row.status !== "running") continue;
        // A row this process started is a live turn; only a row whose boot id
        // differs (or is missing, from an older build) is orphaned.
        if (row.bootId === PROCESS_BOOT_ID) continue;
        row.status = "failed";
        row.error = "process restarted before the answer arrived";
        row.finishedAt = now;
        row.durationMs = now - row.createdAt;
        staled.push({ ...row });
      }
    }, this.port.context);

    // The harness may resume the interrupted parent turn and ask again. At boot
    // only — a read may be happening inside that very conversation, and aborting
    // it there would cancel the retry the person just sent. Stop both ends of
    // the orphaned chain: the receiver frees its queue, the caller its run.
    if (options.aborts === true) {
      const receivers = [...new Set(staled.map((row) => Number(row.toConversationId)))];
      for (const id of receivers) {
        const handle = await this.port.harness.conversation(id as ConversationId, this.port.context).catch(() => undefined);
        await handle?.abort(this.port.context).catch(() => undefined);
      }
      const callers = [...new Set(staled.map((row) => Number(row.fromConversationId)))];
      for (const id of callers) {
        const handle = await this.port.harness.conversation(id as ConversationId, this.port.context).catch(() => undefined);
        await handle?.abort(this.port.context).catch(() => undefined);
      }
    }

    if (staled.length > 0) this.port.events?.log("handoff.reconciled", { count: staled.length });
    return staled.length;
  }

  /** The transcript card on the caller's conversation. */
  private async writeCard(conversationId: number, data: {
    id: string;
    from: string;
    to: string;
    status: HandoffItem["status"];
    summary?: string;
    toConversationId?: string;
    durationMs?: number;
    totalTokens?: number;
    costUsd?: number;
  }): Promise<void> {
    await this.port.harness.commit(async (tx) => {
      await tx.appendEntry(HandoffEntry, conversationId as ConversationId, { data });
    }, this.port.context);
  }
}

function failed(message: string): HandoffResult {
  return { status: "failed", summary: "", evidence: "", answerEntryId: 0, error: message };
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) =>
      part && typeof part === "object" && "text" in part
        ? String((part as { text: unknown }).text)
        : "",
    )
    .join("");
}
