import { randomUUID } from "node:crypto";
import { basename, join } from "node:path";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import type { Context } from "@earendil-works/chord/context";
import {
  AssistantEntry,
  createRegistry,
  Harness,
  type Conversation,
  type ConversationId,
  type EntryId,
  type Report,
  type TaskId,
  type Tx,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createCodemodeExtension } from "@earendil-works/pi-durable/codemode";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import type { NovaConfig, ThinkingLevel } from "./config.ts";
import {
  ChatsDoc,
  ChannelLinksDoc,
  BotsDoc,
  BotBindingsDoc,
  BotGroupsDoc,
  BotSessionsDoc,
  BotGroupBindingsDoc,
  AppSourceEntry,
  SpeakerEntry,
  type AppSourceData,
  MemoryDoc,
  NotificationsDoc,
  RemindersDoc,
  RoutinesDoc,
  ApprovalsDoc,
  FeedbackDoc,
  type ApprovalItem,
  type BotItem,
  type BotGroupItem,
  type ChatMeta,
  type ChannelLinkItem,
  type MemoryFact,
  type ReminderItem,
  type RoutineItem,
  type RoutineSchedule,
} from "./docs.ts";
import { FeedbackService } from "./feedback/service.ts";
import { parseFeedbackExportConfig } from "./feedback/exporter.ts";
import type { FeedbackInput, FeedbackItem } from "./feedback/types.ts";
import { ReminderExtension, ReminderTask, type ReminderInput } from "./extensions/reminders.ts";
import { UsageExtension } from "./usage/extension.ts";
import { UsageDoc, summarizeUsage, type UsageEntry, type UsageSummary } from "./usage/ledger.ts";
import { createFilesExtension } from "./extensions/files.ts";
import { createCanvasExtension } from "./extensions/canvases.ts";
import { ApprovalDecision, computeApprovalActionId } from "./extensions/approval.ts";
import { createMemoryExtension } from "./extensions/memory.ts";
import { createClockExtension, createPersonaExtension } from "./extensions/persona.ts";
import { loadPersona, resolvePersona, savePersona, type PersonaProfile, type PersonaRef } from "./persona/store.ts";
import { createWebExtension } from "./extensions/web.ts";
import { RoutineExtension, RoutineTask, nextRunAt, validateSchedule, type RoutineInput } from "./extensions/routines.ts";
import { assertModel, createAgentModelSetup, effectiveThinkingLevel, setThinkingLevel, type AgentModelSetup } from "./models.ts";
import { SkillRegistry } from "./skills/registry.ts";
import { createSkillsExtension } from "./extensions/skills.ts";
import { McpManager } from "./mcp/manager.ts";
import { createMcpExtension } from "./extensions/mcp.ts";
import { PolicyEngine } from "./policy/engine.ts";
import { createGuardExtension } from "./extensions/guard.ts";
import { SpillStore } from "./workspace/spill.ts";
import { createAskBotExtension } from "./extensions/ask-bot.ts";
import { HandoffService } from "./handoffs/service.ts";
import { approvalsVisibleTo } from "./handoffs/rules.ts";
import { SandboxManager } from "./sandbox/manager.ts";
import { ExecutionRouter } from "./sandbox/execution-router.ts";
import { createSandboxExtension } from "./extensions/sandbox.ts";
import { createComputerExtension } from "./extensions/computer.ts";
import { EventLog } from "./observability/event-log.ts";
import { OtelTracer, scanWatchdog, type WatchdogVerdict } from "./observability/index.ts";
import { applyDreamProposal, extractDreamProposals, type DreamTranscriptEntry } from "./memory/dream.ts";
import { ChannelManager } from "./channels/manager.ts";
import type { ChannelId } from "./channels/types.ts";
import { GoalsExtension } from "./extensions/goals.ts";
import { GoalEntry, GoalsDoc, InboxDoc } from "./docs.ts";
import type { GoalItem, GoalStatus } from "./goals/types.ts";
import { GOAL_STATUSES, MAX_GOALS, MAX_EVIDENCE, MAX_CRITERIA } from "./goals/types.ts";
import { addEvidence, budgetState, cloneGoal, createGoal, progressOf, setStatus, toggleCriterion } from "./goals/service.ts";
import { buildTimeline, type Timeline } from "./flight/recorder.ts";
import { SkillForge, draftFromTranscript, type SkillDraft } from "./skills/forge.ts";
import { BotService } from "./host/bots.ts";
import {
  applySupersede,
  clampConfidence,
  memoryStats,
  legacyFactToMemory,
  memoryToLegacyFact,
} from "./memory/service.ts";
import { createMemorySearch, type MemorySearch, type MemorySearchStatus } from "./memory/search.ts";
import {
  MemlogBackend,
  memlogMapQueue,
  memlogRoleFor,
  memlogSessionFor,
  memlogWeightFor,
} from "./memory/memlog.ts";
import { MemoryHistoryStore } from "./memory/history.ts";
import { MEMORY_SCOPES, normalizeScope, type MemoryItem, type MemoryKind, type MemoryQuery, type MemoryScope } from "./memory/types.ts";
import { isMemoryExpired } from "./memory/service.ts";
import { decideHeartbeat, heartbeatLine, type HeartbeatConfig, type HeartbeatInput } from "./heartbeat.ts";
import { buildInbox, type InboxItem, type InboxState } from "./inbox/service.ts";
import { resolveMemoryViewer, resolveWriteScope } from "./memory/viewer.ts";
import { filterMemoryItems } from "./memory/service.ts";
import { exportMemory, parseMemoryExport, type MemoryExport, type MemoryImportResult } from "./memory/portable.ts";
import { rankTranscriptHits, type TranscriptHit } from "./search/transcript.ts";
import {
  listDirectory,
  moveEntry,
  removeEntry,
  resolveSafe,
  WorkspacePathError,
  type WorkspaceEntry,
} from "./workspace/paths.ts";
import { searchWorkspace, type WorkspaceSearchResult } from "./workspace/search.ts";
import { HttpError } from "./http.ts";

import { NotFoundError } from "./errors.ts";
export { NotFoundError };

export type ConversationSummary = {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  archived: boolean;
  /** Machinery, not a rail row; the evidence view opens it by id. */
  internal?: boolean;
  bot?: {
    id: string;
    name: string;
    color: string;
    avatarEmoji?: string;
    avatarShape?: string;
  };
  group?: {
    id: string;
    name: string;
    memberCount: number;
    /** Display identity of each member; never their instructions. */
    members?: Array<{ id: string; name: string; color: string; avatarEmoji?: string; avatarShape?: string }>;
  };
  agent: {
    provider: string;
    modelId: string;
    modelName: string;
    thinkingLevel: string;
  };
};

/** What the memory drawer renders: the store, its summary, and what is awaiting review. */
export type MemoryView = {
  items: MemoryItem[];
  facts: MemoryFact[];
  stats: ReturnType<typeof memoryStats>;
  vectors: MemorySearchStatus;
  /** Proposed memories the owner has not confirmed yet, newest first. */
  pending: Array<{ id: string; text: string; kind: MemoryKind; scope: string; createdAt: number }>;
};

export type MessagePage = {
  conversation: ConversationSummary;
  entries: unknown[];
  hasMore: boolean;
};

export type WorkspaceListing = {
  path: string;
  entries: WorkspaceEntry[];
};

export type WorkspaceFile = {
  path: string;
  text: string;
  bytes: number;
  truncated: boolean;
};

/** What a dropped file produced: its workspace path and whether it is text. */
export type WorkspaceUpload = {
  path: string;
  name: string;
  bytes: number;
  text?: string;
};

/**
 * Tools a permanent grant is refused for.
 *
 * These delete, send, or spend: the three an approval exists to make deliberate.
 * "Allow this once" and "allow for this session" stay available; only the
 * permanent rung is withheld.
 */
const HIGH_RISK_TOOLS = new Set(["run_command", "delete_skill", "mcp_call"]);

const WORKSPACE_READ_LIMIT = 256 * 1024;
const WORKSPACE_WRITE_LIMIT = 2 * 1024 * 1024;

export type AskResult = {
  status: "done" | "unanswered";
  answer?: string;
  reason?: string;
  detail?: string;
  conversationId: string;
};

function confidenceFraction(value: number | undefined): number {
  if (value === undefined) return 1;
  return clampConfidence(value > 1 ? value / 100 : value);
}

function asConversationId(raw: string | number): ConversationId {
  const value = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isInteger(value) || value <= 0) throw new NotFoundError("Unknown conversation");
  return value as ConversationId;
}

function titleFrom(text: string): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length === 0) return "New chat";
  return clean.length > 60 ? `${clean.slice(0, 57)}...` : clean;
}

/**
 * Builds the input submission, tagging it when a non-chat caller asked.
 *
 * The tag is an entry kind the usage task reads back, and it carries no model
 * content, so the prompt is byte-identical to the untagged case.
 */
function inputDraft(
  text: string,
  requestId: string | undefined,
  origin: { source: AppSourceData["source"]; ref?: string } | undefined,
): { type: "input"; content: string; requestId: string; entry?: { kind: string; data: AppSourceData } } {
  const draft = { type: "input" as const, content: text, requestId: requestId ?? randomUUID() };
  if (!origin || origin.source === "chat") return draft;
  return {
    ...draft,
    entry: {
      kind: AppSourceEntry.kind,
      data: { source: origin.source, ...(origin.ref ? { ref: origin.ref } : {}) },
    },
  };
}

function textOfContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (part && typeof part === "object" && "text" in part ? String((part as { text: unknown }).text) : ""))
      .join("");
  }
  return "";
}

export class AgentHost {
  readonly config: NovaConfig;
  readonly setup: AgentModelSetup;
  readonly harness: Harness;
  readonly root: Conversation;
  readonly context: Context = BACKGROUND_CONTEXT;
  readonly storagePath: string;
  readonly reports: Report[] = [];
  readonly skills: SkillRegistry;
  readonly mcp: McpManager;
  readonly policy: PolicyEngine;
  readonly sandbox: SandboxManager;
  readonly executionRouter: ExecutionRouter;
  readonly events: EventLog;
  readonly tracer = new OtelTracer({ serviceName: "nova" });
  readonly channels: ChannelManager;
  readonly forge: SkillForge;
  readonly memorySearch: MemorySearch;
  readonly memoryHistory: MemoryHistoryStore;
  /** Long-term memory engine (memlog); best-effort, never load-bearing. */
  readonly memlogBackend: MemlogBackend;
  readonly feedback: FeedbackService;
  readonly codemodeSandbox: CodemodeSandbox;
  /** Live profile the persona extension reads; replaced in place on save. */
  readonly persona: PersonaRef;
  /** Bots and groups; the multi-bot roadmap extends this module, not the host. */
  private readonly botService: BotService;
  /** Delegation between bots: sessions, queues, and the audit trail. */
  handoffs!: HandoffService;

  private constructor(
    config: NovaConfig,
    setup: AgentModelSetup,
    harness: Harness,
    root: Conversation,
    storagePath: string,
    persona: PersonaRef,
    services: {
      skills: SkillRegistry;
      mcp: McpManager;
      policy: PolicyEngine;
      sandbox: SandboxManager;
      executionRouter: ExecutionRouter;
      events: EventLog;
      channels: ChannelManager;
      forge: SkillForge;
      memorySearch: MemorySearch;
      memoryHistory: MemoryHistoryStore;
      memlogBackend: MemlogBackend;
      feedback: FeedbackService;
      codemodeSandbox: CodemodeSandbox;
    },
  ) {
    this.config = config;
    this.setup = setup;
    this.harness = harness;
    this.root = root;
    this.storagePath = storagePath;
    this.persona = persona;
    this.skills = services.skills;
    this.mcp = services.mcp;
    this.policy = services.policy;
    this.sandbox = services.sandbox;
    this.executionRouter = services.executionRouter;
    this.events = services.events;
    this.channels = services.channels;
    this.forge = services.forge;
    this.memorySearch = services.memorySearch;
    this.memoryHistory = services.memoryHistory;
    this.memlogBackend = services.memlogBackend;
    this.feedback = services.feedback;
    this.codemodeSandbox = services.codemodeSandbox;
    this.botService = new BotService({
      harness: this.harness,
      context: this.context,
      events: this.events,
      setup: this.setup,
      persona: this.persona,
      configure: (conversationId, change) => this.configure(conversationId, change),
      requireConversation: async (conversationId) => {
        const conv = await this.conversation(conversationId);
        return { id: conv.id };
      },
      ensureGroupWorkspace: (groupId) => this.ensureGroupWorkspace(groupId),
    });
  }

  static async open(config: NovaConfig): Promise<AgentHost> {
    const setup = createAgentModelSetup(config);
    const storagePath = join(config.dataDir, "nova.sqlite");
    const storage = await openNodeSqliteStorage(storagePath);
    const context = BACKGROUND_CONTEXT;

    const skills = new SkillRegistry(join(config.dataDir, "skills"));
    const forge = new SkillForge(join(config.dataDir, "skills-drafts"), skills);
    const mcp = new McpManager(join(config.dataDir, "mcp", "servers.json"));
    const policy = new PolicyEngine(join(config.dataDir, "policy.json"));
    await Promise.all([skills.ensureRoot(), forge.ensureRoot(), mcp.load(), policy.load()]);
    const sandbox = new SandboxManager({
      dataDir: config.dataDir,
      workspaceDir: config.workspaceDir,
      settings: {
        mode: config.sandbox,
        image: config.sandboxImage,
        network: config.sandboxNetwork,
        timeoutSeconds: config.sandboxTimeoutSeconds,
        server: config.sandboxServer,
        apiKey: config.sandboxApiKey,
      },
    });
    const executionRouter = new ExecutionRouter({
      dataDir: config.dataDir,
      defaultWorkspaceDir: config.workspaceDir,
      settings: sandbox.settings,
    });
    const events = new EventLog({ dir: join(config.dataDir, "logs") });
    // The memlog long-term-memory engine. "auto" enables it only when the
    // configured binary exists; every call is best-effort and recall degrades
    // to the built-in ranker when memlog is unavailable.
    const memlogBackend = new MemlogBackend({
      backend: config.memoryBackend ?? "auto",
      binary: config.memlogBinary,
      dataDir: config.memlogDataDir ?? join(config.dataDir, "memlog"),
      timeoutMs: config.memlogTimeoutMs,
    });
    const memorySearch = createMemorySearch({
      mode: config.memoryVectors,
      ranking: config.memoryRanking,
      memlog: memlogBackend,
      indexPath: join(config.dataDir, "memory-vectors.sqlite"),
      embeddingBaseUrl: config.embeddingBaseUrl,
      embeddingApiKey: config.embeddingApiKey,
      embeddingModel: config.embeddingModel,
      embeddingDim: config.embeddingDim,
      rerank: {
        mode: config.memoryRerank,
        baseUrl: config.rerankBaseUrl,
        apiKey: config.rerankApiKey,
        model: config.rerankModel,
        timeoutMs: config.rerankTimeoutMs,
        candidates: config.rerankCandidates,
      },
    });
    const memoryHistory = new MemoryHistoryStore(join(config.dataDir, "memory-history.sqlite"), {
      ...(memorySearch.index?.provider !== undefined ? { embeddingProvider: memorySearch.index.provider } : {}),
    });
    memoryHistory.open();
    const codemodeSandbox = new CodemodeSandbox({
      memoryLimitBytes: 128 * 1024 * 1024,
      timeoutMs: 120_000,
    });

    const registry = createRegistry();
    const personaProfile = await loadPersona(config.dataDir);
    const persona = resolvePersona(config, personaProfile);
    registry.install(createPersonaExtension(persona));
    registry.install(
      createMemoryExtension(memorySearch, {
        autoAcceptConfidence: config.memoryAutoAcceptConfidence,
        history: memoryHistory,
        memlog: memlogBackend,
      }),
    );
    registry.install(GoalsExtension);
    registry.install(createSkillsExtension(skills));
    registry.install(createMcpExtension(mcp));
    registry.install(
      createCodemodeExtension({
        sandbox: codemodeSandbox,
        models: false,
        inlineBudget: 200,
      }),
    );
    const resolveProvider = async (conversationId?: string) => {
      const bot = conversationId ? await hostRef?.conversationBot(conversationId).catch(() => undefined) : undefined;
      return executionRouter.providerFor(bot?.id);
    };
    registry.install(
      createSandboxExtension(sandbox, { evaluate: (input) => policy.evaluate(input) }, { resolveProvider }),
    );
    registry.install(
      createComputerExtension(
        sandbox,
        { evaluate: (input) => policy.evaluate(input) },
        { allowPrivateFetch: config.allowPrivateFetch, resolveProvider },
      ),
    );
    const spill = new SpillStore(join(config.dataDir, "spill"));
    registry.install(createGuardExtension(policy, {
      spill,
      handoffGrant: (conversationId) => hostRef?.handoffs.grantFor(conversationId),
    }));
    registry.install(ReminderExtension);
    registry.install(createFilesExtension(config.workspaceDir, policy));
    registry.install(createCanvasExtension(config.workspaceDir));
    registry.install(createWebExtension(config.allowPrivateFetch));
    registry.install(RoutineExtension);
    registry.install(UsageExtension);

    let hostRef: AgentHost | undefined;
    // Keep ordinary web chats near a small context budget. Models advertise
    // 128k–1M windows, but a long chat's prefill then dominates every reply;
    // summarize at ~20k and keep ~8k verbatim instead of waiting for 999k.
    const LATENCY_CONTEXT_TOKENS = 20_000;
    const LATENCY_KEEP_RECENT_TOKENS = 8_000;
    const compactionOverrides = Object.fromEntries(
      setup.modelsInfo
        .filter((model) => model.contextWindow > LATENCY_CONTEXT_TOKENS * 2)
        .map((model) => [
          `${model.provider}/${model.id}`,
          {
            reserveTokens: Math.max(16_384, model.contextWindow - LATENCY_CONTEXT_TOKENS),
            backgroundTokens: Math.max(4_096, LATENCY_CONTEXT_TOKENS - LATENCY_KEEP_RECENT_TOKENS - 4_000),
            keepRecentTokens: LATENCY_KEEP_RECENT_TOKENS,
          },
        ]),
    );
    const harness = await Harness.open(
      storage,
      {
        models: setup.models,
        registry,
        settings: {
          retry: { maxRetries: 2 },
          compaction: {
            enabled: true,
            ...(Object.keys(compactionOverrides).length > 0 ? { modelOverrides: compactionOverrides } : {}),
          },
          toolExecution: "parallel",
          steeringMode: "all",
          followUpMode: "all",
          // Push streamed partials to the web client sooner than the 100ms
          // default so text starts appearing right after the first model token.
          progress: { partialIntervalMs: 40, outputIntervalMs: 80, persistWithinMs: 1_000 },
        },
        onReport: (report) => {
          hostRef?.reports.push(report);
          if (hostRef && hostRef.reports.length > 50) hostRef.reports.shift();
          const detail = report.error instanceof Error ? report.error.message : String(report.error);
          console.warn(`[nova] report ${report.kind}: ${detail}`);
        },
      },
      context,
    );

    const root = await harness.root(context, {
      agent: {
        model: { provider: setup.providerId, modelId: setup.modelId },
        thinkingLevel: setup.thinkingLevel,
      },
    });
    // A model picked in Magpie is the app's default: apply it to the root
    // conversation when the configured model differs from the stored one.
    if (config.modelId !== undefined) {
      const agent = await root.agent(context);
      if (agent.model?.provider !== setup.providerId || agent.model?.modelId !== setup.modelId) {
        await root.configure(
          {
            model: { provider: setup.providerId, modelId: setup.modelId },
            thinkingLevel: setup.thinkingLevel,
          },
          context,
        );
      }
    }

    const feedback = new FeedbackService({
      harness,
      context,
      namespace: config.dataDir,
      events,
      exportConfig: parseFeedbackExportConfig(
        config.feedbackExportUrl,
        config.feedbackExportToken,
        config.feedbackExportTimeoutMs,
      ),
    });

    const channels = new ChannelManager({
      dataDir: config.dataDir,
      workspaceDir: config.workspaceDir,
      host: {
        ensureConversation: async (channelId, title) => host.ensureChannelConversation(channelId, title),
        ask: async (conversationId, text) => {
          // A channel turn can sit on an approval for a while; the web UI's
          // default would turn that into a false "it failed" reply.
          const result = await host.ask(conversationId, text, undefined, config.channelAskTimeoutMs);
          return { status: result.status, answer: result.answer, reason: result.reason };
        },
        resolveAgent: async (agentId) => host.resolveChannelAgent(agentId),
        bindAgent: async (conversationId, agent) => host.applyChannelAgent(conversationId, agent),
        // Text `y`/`n` on a channel answers the oldest pending approval for that
        // conversation. The web UI is richer, but a phone should not be locked out
        // of the one decision a channel turn is waiting on.
        pendingApprovals: async (conversationId) => {
          const [state, rows] = await Promise.all([
            host.approvals(),
            host.handoffs.list().catch(() => []),
          ]);
          return approvalsVisibleTo({
            approvals: state.items,
            handoffs: rows,
            conversationId,
          });
        },
        decideApproval: async (id, allow) => {
          const result = await host.decideApproval(id, allow);
          return { status: result.status };
        },
        groupSpeaker: async (conversationId) => {
          const group = await host.conversationGroup(conversationId).catch(() => undefined);
          if (!group) return undefined;
          return (await host.conversationBot(conversationId).catch(() => undefined))?.name;
        },
      },
      logger: (level, message, detail) => {
        if (level === "error") console.error(`[nova] ${message}`, detail ?? "");
        else if (level === "warn") console.warn(`[nova] ${message}`, detail ?? "");
      },
    });

    const host = new AgentHost(config, setup, harness, root, storagePath, persona, {
      skills,
      mcp,
      policy,
      sandbox,
      executionRouter,
      events,
      channels,
      forge,
      memorySearch,
      memoryHistory,
      memlogBackend,
      feedback,
      codemodeSandbox,
    });
    hostRef = host;
    memoryHistory.setSyncSource({
      listSessions: async () => {
        const chats = await harness.snapshot(ChatsDoc, context);
        return (chats?.items ?? []).map((meta) => ({
          id: meta.id,
          title: meta.title,
          createdAt: meta.createdAt,
          updatedAt: meta.updatedAt,
          archived: meta.archived,
          ...(meta.internal !== undefined ? { internal: meta.internal } : {}),
        }));
      },
      readEntries: async (conversationId) => {
        const conv = await harness.conversation(asConversationId(conversationId), context);
        if (!conv) return [];
        const all = [];
        let cursor: Parameters<typeof conv.entries>[2] = undefined;
        while (true) {
          const page = await conv.entries({ order: "ascending" }, 500, cursor, context);
          all.push(...page.items);
          if (!page.next || page.items.length === 0) break;
          cursor = page.next;
        }
        return all;
      },
    });
    // The ask_bot tool reaches the bot catalog through the host, so the service
    // is created after the host exists and handed to the registry here.
    const handoffs = new HandoffService({
      harness,
      context,
      bots: {
        bots: async () => (await hostRef?.bots() ?? []).map((bot) => ({ id: bot.id, name: bot.name, delegate: bot.delegate, delegateTools: bot.delegateTools })),
        requireBot: async (id) => hostRef?.requireBot(id),
      },
      groupOf: async (conversationId) => (await hostRef?.conversationGroup(conversationId))?.id,
      setup: {
        providerId: setup.providerId,
        modelId: setup.modelId,
        thinkingLevel: setup.thinkingLevel,
        resolveThinkingLevel: (provider, modelId) => {
          const model = setup.models.getModel(provider as never, modelId);
          return model ? effectiveThinkingLevel(model, setup.thinkingLevel) : setup.thinkingLevel;
        },
      },
      events,
    });
    host.handoffs = handoffs;
    registry.install(createAskBotExtension(handoffs));
    // Last: its second-precision clock must not break the cacheable prompt prefix.
    registry.install(createClockExtension());
    await host.ensureDocs();
    await host.feedback.resumePending();
    await host.migrateMemory();
    // Mirror memories written before the memlog backend existed and refresh its
    // index. Background work: it must never hold the first request, and it
    // swallows its own errors (warmMemlog) because recall works without it.
    void host.warmMemlog();
    await host.reconcileChats();
    await host.reconcileDefaultModel();
    await host.reconcileThinkingLevels();
    harness.resume();
    // A previous process may have died between a handoff's submit and its
    // answer. Its in-memory queue is gone, so no one will settle those rows;
    // leaving them `running` would block fan-out forever. This runs after
    // `resume()` so the commit lands on the resumed storage rather than a
    // pre-resume view the runtime may discard.
    await handoffs.reconcileStale({ aborts: true }).catch((error) => {
      console.warn(`[nova] handoff reconcile failed: ${error instanceof Error ? error.message : String(error)}`);
    });
    if (config.channelAutoStart) {
      // IM adapters can take seconds to connect (WhatsApp QR, QQ, Discord).
      // Never hold the first web request — especially the first model turn —
      // behind that; they connect in the background and report status live.
      void channels.start().catch((error) => {
        console.warn("[nova] channel startup failed", error);
      });
    }
    events.log("host.started", {
      provider: setup.providerId,
      model: setup.modelId,
      sandbox: config.sandbox,
    });
    return host;
  }

  private async ensureDocs(): Promise<void> {
    await this.harness.commit(async (tx) => {
      await tx.doc(ChatsDoc);
      await tx.doc(MemoryDoc);
      await tx.doc(RemindersDoc);
      await tx.doc(RoutinesDoc);
      await tx.doc(ApprovalsDoc);
      await tx.doc(NotificationsDoc);
      await tx.doc(ChannelLinksDoc);
      await tx.doc(GoalsDoc);
      await tx.doc(BotsDoc);
      await tx.doc(BotBindingsDoc);
      await tx.doc(BotGroupsDoc);
      await tx.doc(BotGroupBindingsDoc);
      await tx.doc(UsageDoc);
      await tx.doc(InboxDoc);
      await tx.doc(FeedbackDoc);
    }, this.context);
  }

  /**
   * Brings an existing memory store onto the current scope model.
   *
   * Three things happened as the product grew: flat `facts` became structured
   * items, `global` became `account` when one account got several bots, and
   * owner fields appeared for the narrower scopes. Each step is idempotent, so
   * this runs on every open and is a no-op once the store is current.
   */
  private async migrateMemory(): Promise<void> {
    await this.harness.commit(async (tx) => {
      const state = await tx.doc(MemoryDoc);
      const items = (state.items ??= []);
      const now = Date.now();
      for (const fact of state.facts ?? []) {
        if (items.some((item) => item.id === fact.id)) continue;
        items.push(legacyFactToMemory(fact));
      }
      if ((state.facts ?? []).length > 0) {
        state.facts = [];
        state.migratedAt = now;
      }
      for (const item of items) {
        if (!Number.isFinite(item.confidence)) item.confidence = 1;
        if (!Number.isFinite(item.revision)) item.revision = 1;
        if (!Number.isFinite(item.useCount)) item.useCount = 0;
        // `global` was the pre-multi-bot name for "every assistant in this
        // account"; rewriting it is what makes the narrower scopes meaningful.
        if (!MEMORY_SCOPES.includes(item.scope)) item.scope = normalizeScope(item.scope);
      }
    }, this.context);
  }

  private async reconcileChats(): Promise<void> {
    const page = await this.harness.commit(
      (tx) => tx.scanConversations({ order: "ascending" }, 1_000),
      this.context,
    );
    const chats = await this.harness.snapshot(ChatsDoc, this.context);
    const known = new Set((chats?.items ?? []).map((item) => item.id));
    const existing = new Set(page.items.map((conversation) => String(conversation.id)));
    const missing = page.items.filter((conversation) => !known.has(String(conversation.id)));
    const stale = (chats?.items ?? []).filter((item) => !existing.has(item.id));
    if (missing.length === 0 && stale.length === 0) return;

    const now = Date.now();
    const additions: ChatMeta[] = [];
    for (const conversation of missing) {
      const conv = await this.harness.conversation(conversation.id, this.context);
      if (!conv) continue;
      let title = String(conversation.id) === String(this.root.id) ? "Home" : "New chat";
      try {
        const entries = await conv.entries({ order: "ascending" }, 50, undefined, this.context);
        const firstUser = entries.items.find((entry) => entry.kind === "pi.user");
        const message = firstUser?.model?.[0];
        if (message?.role === "user") title = titleFrom(textOfContent(message.content));
      } catch {
        // keep the fallback title
      }
      additions.push({ id: String(conversation.id), title, createdAt: now, updatedAt: now, archived: false });
    }
    await this.harness.commit(async (tx) => {
      const doc = await tx.doc(ChatsDoc);
      if (stale.length > 0) {
        const staleIds = new Set(stale.map((item) => item.id));
        doc.items = doc.items.filter((item) => !staleIds.has(item.id));
      }
      for (const addition of additions) {
        if (!doc.items.some((item) => item.id === addition.id)) doc.items.push(addition);
      }
    }, this.context);
  }

  /**
   * An explicit single-model install exposes one model; when the operator
   * changes it in the environment, existing chats would otherwise keep the
   * old (often slower) model forever. Sync them once per model change. In a
   * multi-model catalog the person can pick per chat, so never touch them.
   */
  private async reconcileDefaultModel(): Promise<void> {
    if (this.setup.modelsInfo.length !== 1) return;
    const key = `${this.setup.providerId}/${this.setup.modelId}`;
    const chats = await this.harness.snapshot(ChatsDoc, this.context);
    if (chats?.modelSyncedTo === key) return;
    const page = await this.harness.commit(
      (tx) => tx.scanConversations({ order: "ascending" }, 1_000),
      this.context,
    );
    const ids = new Set<string>([String(this.root.id), ...page.items.map((conversation) => String(conversation.id))]);
    const model = this.setup.models.getModel(this.setup.providerId as never, this.setup.modelId);
    const thinking = effectiveThinkingLevel(model, this.setup.thinkingLevel);
    for (const id of ids) {
      const conv = await this.harness.conversation(asConversationId(id), this.context);
      if (!conv) continue;
      const agent = await conv.agent(this.context);
      if (agent.model?.provider === this.setup.providerId && agent.model?.modelId === this.setup.modelId) continue;
      await conv.configure(
        { model: { provider: this.setup.providerId, modelId: this.setup.modelId }, thinkingLevel: thinking },
        this.context,
      );
    }
    await this.harness.commit(async (tx) => {
      const doc = await tx.doc(ChatsDoc);
      doc.modelSyncedTo = key;
    }, this.context);
  }

  /** with what the selected model accepts
   * and with the latency-friendly default.
   *
   * The old nova default was `medium`; for models whose thinkingLevelMap does
   * not support `medium` (for example Magpie's `group/ds`), pi-ai clamps that
   * up to `high`, silently doubling reasoning time. The full sweep runs once
   * per shard (the flag lives in `nova.chats`); later opens only re-check the
   * root conversation, so a restart is not O(number of chats).
   */
  private async reconcileThinkingLevels(): Promise<void> {
    const chats = await this.harness.snapshot(ChatsDoc, this.context);
    const migrated = chats?.thinkingLevelMigratedAt !== undefined;
    if (migrated) {
      await this.clampThinkingLevel(this.root.id, false);
      return;
    }
    const page = await this.harness.commit(
      (tx) => tx.scanConversations({ order: "ascending" }, 1_000),
      this.context,
    );
    const ids = new Set<string>([String(this.root.id), ...page.items.map((conversation) => String(conversation.id))]);
    for (const id of ids) await this.clampThinkingLevel(asConversationId(id), true);
    await this.harness.commit(async (tx) => {
      const doc = await tx.doc(ChatsDoc);
      doc.thinkingLevelMigratedAt = Date.now();
    }, this.context);
  }

  /** Clamp one conversation to its model's supported levels; migrateMedium only on the one-time sweep. */
  private async clampThinkingLevel(id: ConversationId, migrateMedium: boolean): Promise<void> {
    const conv = await this.harness.conversation(id, this.context);
    if (!conv) return;
    const agent = await conv.agent(this.context);
    const provider = agent.model?.provider ?? this.setup.providerId;
    const modelId = agent.model?.modelId ?? this.setup.modelId;
    const model = this.setup.models.getModel(provider as never, modelId);
    if (!model) return;
    const stored = setThinkingLevel(String(agent.thinkingLevel ?? "")) ?? "low";
    const requested = migrateMedium && stored === "medium" ? this.setup.thinkingLevel : stored;
    const effective = effectiveThinkingLevel(model, requested);
    if (agent.thinkingLevel === effective) return;
    await conv.configure({ model: { provider, modelId }, thinkingLevel: effective }, this.context);
  }

  async listChats(includeArchived = false): Promise<ConversationSummary[]> {
    const chats = await this.harness.snapshot(ChatsDoc, this.context);
    const items = [...(chats?.items ?? [])]
      // A bot's private session is reachable through a handoff, not through the
      // rail: listing one row per bot per group would bury real conversations.
      .filter((item) => !item.internal && (includeArchived || !item.archived))
      .sort((a, b) => b.updatedAt - a.updatedAt);
    const summaries = await Promise.all(items.map((item) => this.summary(item)));
    return summaries.filter((summary): summary is ConversationSummary => summary !== undefined);
  }

  private async summary(meta: ChatMeta): Promise<ConversationSummary | undefined> {
    const id = asConversationId(meta.id);
    const conv = await this.harness.conversation(id, this.context);
    if (!conv) return undefined;
    const agent = await conv.agent(this.context);
    const model = agent.model;
    const provider = model?.provider ?? this.setup.providerId;
    const modelId = model?.modelId ?? this.setup.modelId;
    const binding = await this.conversationBot(String(id));
    const group = await this.conversationGroup(String(id));
    // The rail shows a group as its members, so the summary carries the display
    // identity of each one; instructions stay private to the bots themselves.
    const botsState = group ? await this.harness.snapshot(BotsDoc, this.context) : undefined;
    const memberItems = group
      ? group.botIds
          .map((botId) => botsState?.items.find((bot) => bot.id === botId))
          .filter((bot): bot is NonNullable<typeof bot> => bot !== undefined)
          .map((bot) => ({
            id: bot.id,
            name: bot.name,
            color: bot.color,
            ...(bot.avatarEmoji ? { avatarEmoji: bot.avatarEmoji } : {}),
            ...(bot.avatarShape ? { avatarShape: bot.avatarShape } : {}),
          }))
      : undefined;
    return {
      id: String(id),
      title: meta.title,
      createdAt: meta.createdAt,
      updatedAt: meta.updatedAt,
      archived: meta.archived,
      ...(meta.internal ? { internal: true } : {}),
      ...(binding
        ? {
            bot: {
              id: binding.id,
              name: binding.name,
              color: binding.color,
              ...(binding.avatarEmoji ? { avatarEmoji: binding.avatarEmoji } : {}),
              ...(binding.avatarShape ? { avatarShape: binding.avatarShape } : {}),
            },
          }
        : {}),
      ...(group
        ? {
            group: {
              id: group.id,
              name: group.name,
              memberCount: group.botIds.length,
              ...(memberItems && memberItems.length > 0 ? { members: memberItems } : {}),
            },
          }
        : {}),
      agent: {
        provider,
        modelId,
        modelName: this.setup.models.getModel(provider, modelId)?.name ?? modelId,
        thinkingLevel: agent.thinkingLevel,
      },
    };
  }

  async conversation(rawId: string): Promise<Conversation> {
    const conv = await this.harness.conversation(asConversationId(rawId), this.context);
    if (!conv) throw new NotFoundError("Unknown conversation");
    return conv;
  }

  async createChat(title?: string): Promise<ConversationSummary> {
    const conv = await this.harness.createConversation(
      {
        ownership: { kind: "ownerless" },
        agent: {
          model: { provider: this.setup.providerId, modelId: this.setup.modelId },
          thinkingLevel: this.setup.thinkingLevel,
        },
      },
      this.context,
    );
    const now = Date.now();
    const meta: ChatMeta = {
      id: String(conv.id),
      title: title?.trim() || "New chat",
      createdAt: now,
      updatedAt: now,
      archived: false,
    };
    await this.harness.commit(async (tx) => {
      const doc = await tx.doc(ChatsDoc);
      doc.items.push(meta);
    }, this.context);
    const summary = await this.summary(meta);
    if (!summary) throw new Error("Created conversation is missing");
    return summary;
  }

  private async updateMeta(rawId: string, change: (meta: ChatMeta) => void): Promise<ChatMeta> {
    const id = asConversationId(rawId);
    return await this.harness.commit(async (tx) => {
      const doc = await tx.doc(ChatsDoc);
      let meta = doc.items.find((item) => item.id === String(id));
      if (!meta) {
        const now = Date.now();
        meta = { id: String(id), title: "New chat", createdAt: now, updatedAt: now, archived: false };
        doc.items.push(meta);
      }
      change(meta);
      return { ...meta };
    }, this.context);
  }

  async setChatTitle(rawId: string, title: string): Promise<ChatMeta> {
    const clean = titleFrom(title);
    return this.updateMeta(rawId, (meta) => {
      meta.title = clean;
      meta.updatedAt = Date.now();
    });
  }

  async setArchived(rawId: string, archived: boolean): Promise<ChatMeta> {
    return this.updateMeta(rawId, (meta) => {
      meta.archived = archived;
      meta.updatedAt = Date.now();
    });
  }

  async deleteConversation(rawId: string): Promise<void> {
    const id = String(asConversationId(rawId));
    await this.harness.commit(
      async (tx) => {
        const doc = await tx.doc(ChatsDoc);
        doc.items = doc.items.filter((item) => item.id !== id);
      },
      this.context,
    );
    await this.bindConversationBot(rawId, undefined).catch(() => {});
  }

  async messages(rawId: string, before?: number, limit = 60): Promise<MessagePage> {
    const conv = await this.conversation(rawId);
    const id = asConversationId(rawId);
    const query = {
      order: "descending" as const,
      ...(before !== undefined ? { maxEntryId: (before - 1) as EntryId } : {}),
    };
    const page = await conv.entries(query, Math.min(200, Math.max(1, limit)), undefined, this.context);
    const entries = [...page.items].reverse();
    const chats = await this.harness.snapshot(ChatsDoc, this.context);
    const meta = chats?.items.find((item) => item.id === String(id));
    const summary = meta ? await this.summary(meta) : undefined;
    if (!summary) throw new NotFoundError("Unknown conversation");
    return { conversation: summary, entries, hasMore: page.next !== undefined };
  }

  async view(rawId: string): Promise<unknown> {
    const conv = await this.conversation(rawId);
    const watch = await conv.watch(this.context);
    const value = watch.value;
    await watch.stop();
    return value;
  }

  /**
   * Search the account's own transcripts. Scans newest conversations first and
   * stops once `limit` hits are collected, so a query that matches nothing
   * costs one page per conversation rather than a full table scan.
   */
  async searchTranscripts(query: string, limit = 40): Promise<{ query: string; hits: TranscriptHit[]; scanned: number }> {
    // Same reasoning as the memory-recall cap in memory/search.ts: the needle
    // is matched against every scanned entry, so a pasted document must not
    // become the search key. 2,000 characters is far past any real query.
    const needle = query.trim().slice(0, 2_000);
    if (needle.length === 0) return { query: "", hits: [], scanned: 0 };
    const capped = Math.min(100, Math.max(1, limit));
    const chats = await this.harness.snapshot(ChatsDoc, this.context);
    const metas = [...(chats?.items ?? [])].sort((a, b) => b.updatedAt - a.updatedAt);
    const hits: TranscriptHit[] = [];
    let scanned = 0;
    for (const meta of metas) {
      if (hits.length >= capped) break;
      const conv = await this.harness.conversation(asConversationId(meta.id), this.context);
      if (!conv) continue;
      scanned += 1;
      const page = await conv.entries({ order: "descending" }, 400, undefined, this.context);
      const found = rankTranscriptHits(page.items, meta.id, needle, capped - hits.length);
      hits.push(...found);
    }
    return { query: needle, hits, scanned };
  }

  /** One directory of the account's private workspace. */
  async listWorkspace(dir: string): Promise<WorkspaceListing> {
    const entries = await listDirectory(this.config.workspaceDir, dir);
    return { path: dir.trim(), entries };
  }

  /**
   * A text file from the workspace. Binary files and files over the read limit
   * are reported rather than streamed: this powers a viewer, not a download.
   */
  async readWorkspaceFile(rawPath: string): Promise<WorkspaceFile> {
    if (rawPath.trim().length === 0) throw new Error("A file path is required.");
    const target = await resolveSafe(this.config.workspaceDir, rawPath, true).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") throw new NotFoundError("Unknown file");
      throw error;
    });
    const { readFile, stat } = await import("node:fs/promises");
    const info = await stat(target).catch(() => undefined);
    if (!info) throw new NotFoundError("Unknown file");
    if (!info.isFile()) throw new Error("Not a file.");
    if (info.size > WORKSPACE_READ_LIMIT) {
      throw new Error(`File is ${info.size} bytes; the viewer reads at most ${WORKSPACE_READ_LIMIT}.`);
    }
    const buffer = await readFile(target);
    if (buffer.includes(0)) throw new Error("This looks like a binary file.");
    return { path: rawPath.trim(), text: buffer.toString("utf8"), bytes: buffer.length, truncated: false };
  }

  /**
   * A workspace file to save rather than render. The viewer rejects binary and
   * large files; this path streams them unchanged.
   */
  async locateWorkspaceFile(rawPath: string): Promise<{ path: string; name: string; size: number }> {
    if (rawPath.trim().length === 0) throw new Error("A file path is required.");
    const target = await resolveSafe(this.config.workspaceDir, rawPath, true).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") throw new NotFoundError("Unknown file");
      throw error;
    });
    const { stat } = await import("node:fs/promises");
    const info = await stat(target).catch(() => undefined);
    if (!info) throw new NotFoundError("Unknown file");
    if (!info.isFile()) throw new HttpError(400, "Not a file.");
    return { path: target, name: basename(target), size: info.size };
  }

  /**
   * Write a text file the user typed in the browser. This is the user acting
   * directly, so it does not park on the approval gate the agent's `write_file`
   * tool uses; the containment check is the same.
   */
  /** The group's shared deliverable folder, created lazily on first bind. */
  async ensureGroupWorkspace(groupId: string): Promise<void> {
    const clean = groupId.trim().replace(/[^A-Za-z0-9._-]/g, "");
    if (clean.length === 0) return;
    const { mkdir } = await import("node:fs/promises");
    await mkdir(join(this.config.workspaceDir, "groups", clean), { recursive: true });
  }

  async writeWorkspaceFile(rawPath: string, text: string): Promise<{ path: string; bytes: number; created: boolean }> {
    const clean = rawPath.trim().replace(/\\/g, "/").replace(/^\/+/, "");
    if (clean.length === 0) throw new WorkspacePathError("A file path is required.");
    const bytes = Buffer.byteLength(text, "utf8");
    if (bytes > WORKSPACE_WRITE_LIMIT) {
      throw new HttpError(413, `File is larger than the ${WORKSPACE_WRITE_LIMIT}-byte write limit.`);
    }
    const target = await resolveSafe(this.config.workspaceDir, clean, false);
    const { mkdir, stat, writeFile } = await import("node:fs/promises");
    const { dirname } = await import("node:path");
    const existing = await stat(target).catch(() => undefined);
    if (existing?.isDirectory()) throw new HttpError(400, "That path is a directory.");
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, text, "utf8");
    return { path: clean, bytes, created: existing === undefined };
  }

  /** Rename or move an entry the user picked in the workspace drawer. */
  async renameWorkspaceEntry(from: string, to: string): Promise<{ from: string; to: string }> {
    return moveEntry(this.config.workspaceDir, from, to);
  }

  /** Delete an entry. Folders must be empty unless `recursive` is set. */
  async deleteWorkspaceEntry(rawPath: string, recursive: boolean): Promise<{ path: string; type: "file" | "dir" }> {
    return removeEntry(this.config.workspaceDir, rawPath, recursive);
  }

  /** Literal text search across the workspace, shared with the agent's tool. */
  async searchWorkspaceFiles(query: string, dir: string, maxResults: number): Promise<WorkspaceSearchResult> {
    return searchWorkspace(this.config.workspaceDir, query, { dir, maxResults });
  }

  /**
   * A drag-and-drop file from the browser.
   *
   * The client names the destination, so a dropped folder stays a folder and a
   * dropped file lands where the person dropped it; the containment check is the
   * same one every other workspace tool uses. Only text-ish payloads are stored
   * inline: binaries are kept on disk but reported with a size, never read back
   * through the API.
   */
  async uploadWorkspaceFile(rawPath: string, name: string, bytes: Buffer): Promise<WorkspaceUpload> {
    const clean = rawPath.trim().replace(/\\/g, "/").replace(/^\/+/, "");
    if (clean.length === 0) throw new WorkspacePathError("A path is required.");
    const target = await resolveSafe(this.config.workspaceDir, clean, false);
    const { mkdir, stat, writeFile } = await import("node:fs/promises");
    const { dirname } = await import("node:path");
    const info = await stat(target).catch(() => undefined);
    if (info?.isDirectory()) throw new HttpError(400, "That path is a directory.");
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, bytes);
    return {
      path: clean,
      name: name.split("/").at(-1) ?? clean.split("/").at(-1) ?? clean,
      bytes: bytes.length,
      text: bytes.includes(0) ? undefined : bytes.toString("utf8"),
    };
  }

  /**
   * The marker a non-chat caller passes so its spend lands in the ledger under
   * the right source. A typed message passes nothing and is charged to `chat`.
   */
  async submit(
    rawId: string,
    content: string,
    requestId?: string,
    origin?: { source: AppSourceData["source"]; ref?: string },
  ): Promise<{ submissionId: string; conversationId: string }> {
    const conv = await this.conversation(rawId);
    const text = await this.routeGroupMessage(rawId, content.trim());
    if (text.length === 0) throw new Error("Message is empty");
    // A group keeps several speakers in one transcript. Record who holds the
    // floor before the turn, so a later mention cannot retroactively relabel
    // the answers that came before it.
    const group = await this.conversationGroup(rawId).catch(() => undefined);
    if (group) {
      const speaker = await this.conversationBot(rawId).catch(() => undefined);
      await this.harness.commit(async (tx) => {
        await tx.appendEntry(SpeakerEntry, conv.id, {
          data: {
            botId: speaker?.id ?? "default",
            name: speaker?.name ?? "nova",
            ...(speaker?.color ? { color: speaker.color } : {}),
            ...(speaker?.avatarShape ? { avatarShape: speaker.avatarShape } : {}),
            ...(speaker?.avatarEmoji ? { avatarEmoji: speaker.avatarEmoji } : {}),
          },
        });
      }, this.context);
    }
    const submission = await conv.submit(
      inputDraft(text, requestId, origin),
      this.context,
    );
    await this.updateMeta(rawId, (meta) => {
      if (meta.title === "New chat" || meta.title === "Home") meta.title = titleFrom(text);
      meta.updatedAt = Date.now();
    });
    return { submissionId: String(submission.id), conversationId: String(conv.id) };
  }

  async ask(
    rawId: string,
    content: string,
    requestId?: string,
    timeoutMs = 180_000,
    origin?: { source: AppSourceData["source"]; ref?: string },
  ): Promise<AskResult> {
    const conv = await this.conversation(rawId);
    const text = await this.routeGroupMessage(rawId, content.trim());
    if (text.length === 0) throw new Error("Message is empty");
    // A group keeps several speakers in one transcript. Record who holds the
    // floor before the turn, so a later mention cannot retroactively relabel
    // the answers that came before it.
    const group = await this.conversationGroup(rawId).catch(() => undefined);
    if (group) {
      const speaker = await this.conversationBot(rawId).catch(() => undefined);
      await this.harness.commit(async (tx) => {
        await tx.appendEntry(SpeakerEntry, conv.id, {
          data: {
            botId: speaker?.id ?? "default",
            name: speaker?.name ?? "nova",
            ...(speaker?.color ? { color: speaker.color } : {}),
            ...(speaker?.avatarShape ? { avatarShape: speaker.avatarShape } : {}),
            ...(speaker?.avatarEmoji ? { avatarEmoji: speaker.avatarEmoji } : {}),
          },
        });
      }, this.context);
    }
    const submission = await conv.submit(
      inputDraft(text, requestId, origin),
      this.context,
    );
    await this.updateMeta(rawId, (meta) => {
      if (meta.title === "New chat" || meta.title === "Home") meta.title = titleFrom(text);
      meta.updatedAt = Date.now();
    });
    const waitContext = withAbortSignal(AbortSignal.timeout(timeoutMs), this.context);
    const settled = await submission.wait(waitContext);
    if (settled.status === "done" && settled.type === "input") {
      const entry = await conv.commit((tx) => tx.entry(AssistantEntry, settled.answer), this.context);
      const message = entry?.model?.[0];
      const answer = message?.role === "assistant" ? textOfContent(message.content) : "";
      return { status: "done", answer, conversationId: String(conv.id) };
    }
    return {
      status: "unanswered",
      reason: settled.status === "unanswered" ? settled.reason : "unknown",
      detail: settled.status === "unanswered" && settled.detail !== undefined ? String(settled.detail) : undefined,
      conversationId: String(conv.id),
    };
  }

  async abort(rawId: string): Promise<void> {
    // Cancel delegated work first: `conv.abort()` waits until the conversation
    // is idle, and a running ask_bot tool is part of that run. Aborting the
    // receiver first settles the tool, which lets the caller go idle instead of
    // letting the delegated turn finish only to discard its result.
    await this.handoffs.cancelForCaller(rawId).catch((error) => {
      console.warn(`[nova] handoff cancel failed: ${error instanceof Error ? error.message : String(error)}`);
    });
    const conv = await this.conversation(rawId);
    await conv.abort(this.context);
  }

  async compact(rawId: string, instructions?: string): Promise<string> {
    const conv = await this.conversation(rawId);
    const id = await conv.compact(instructions, this.context);
    return String(id);
  }

  async configure(
    rawId: string,
    change: { modelId?: string; provider?: string; thinkingLevel?: string },
  ): Promise<{ provider: string; modelId: string; thinkingLevel: ThinkingLevel }> {
    const conv = await this.conversation(rawId);
    const agent = await conv.agent(this.context);
    const provider = change.provider ?? agent.model?.provider ?? this.setup.providerId;
    const modelId = change.modelId ?? agent.model?.modelId ?? this.setup.modelId;
    assertModel(this.setup, provider, modelId);
    let requested: ThinkingLevel | undefined;
    if (change.thinkingLevel !== undefined) {
      requested = setThinkingLevel(change.thinkingLevel);
      if (!requested) throw new HttpError(400, "Unknown thinking level");
    }
    const model = this.setup.models.getModel(provider as never, modelId);
    const stored = setThinkingLevel(String(agent.thinkingLevel ?? "")) ?? "low";
    const thinking = effectiveThinkingLevel(model, requested ?? stored);
    await conv.configure(
      { model: { provider, modelId }, thinkingLevel: thinking },
      this.context,
    );
    await this.updateMeta(rawId, (meta) => {
      meta.updatedAt = Date.now();
    });
    return { provider, modelId, thinkingLevel: thinking };
  }

  /**
   * Lists or searches memory.
   *
   * Two callers want different things from one endpoint. The memory drawer is
   * the account owner looking at their own store, so it sees every scope. A
   * turn asking "what do I remember" passes a viewer and gets only what that
   * bot in that chat may see. The default is unscoped because this method is
   * the admin/UI path; the agent goes through the extension, which always
   * scopes.
   */
  async memory(query: MemoryQuery = {}): Promise<MemoryView> {
    const state = await this.harness.snapshot(MemoryDoc, this.context);
    const items = state?.items ?? [];
    // This method is the account owner's view. A turn that must respect bot,
    // group and conversation boundaries goes through the extension instead, so
    // the default here is "show everything" rather than "show nothing but
    // account", which would look like the narrower scopes had vanished.
    const effective: MemoryQuery = { ...query, scoped: query.scoped ?? false };
    await this.memorySearch.prepare(items);
    const selected = effective.query?.trim()
      ? (await this.memorySearch.search(items, effective.query, { ...effective, limit: effective.limit ?? 100 })).items
      : // The list path needs the same visibility rule as the search path;
          // otherwise a scoped caller that passes no query would receive every
          // memory in the account, which is the exact leak scope exists to stop.
          filterMemoryItems(items, effective)
              .filter((item) => {
                if (effective.kind !== undefined && item.kind !== effective.kind) return false;
                if (effective.scope !== undefined && item.scope !== effective.scope) return false;
                return true;
              })
          .sort((a, b) => {
            // Live memories first; superseded/expired ones drop to the bottom
            // so the drawer reads as "what the agent believes now".
            const aExpired = a.validUntil !== undefined && a.validUntil <= Date.now() ? 1 : 0;
            const bExpired = b.validUntil !== undefined && b.validUntil <= Date.now() ? 1 : 0;
            if (aExpired !== bExpired) return aExpired - bExpired;
            return b.updatedAt - a.updatedAt;
          })
          .slice(0, Math.min(500, effective.limit !== undefined && Number.isFinite(effective.limit) ? effective.limit : 500));
    return {
      items: selected,
      facts: selected.map(memoryToLegacyFact),
      stats: memoryStats(items),
      vectors: this.memorySearch.status,
      // What the inbox needs: proposed memories the owner has not confirmed yet,
      // newest first. Scoping does not apply here — anything proposed is already
      // account-visible, pending is the wider review.
      pending: items
        .filter((item) => item.pending === true)
        .sort((a, b) => b.createdAt - a.createdAt)
        .map((item) => ({ id: item.id, text: item.text, kind: item.kind, scope: item.scope, createdAt: item.createdAt })),
    };
  }

  async addMemory(
    text: string,
    tags: string[] = [],
    options: {
      kind?: MemoryKind;
      scope?: MemoryScope;
      confidence?: number;
      conversationId?: string;
      botId?: string;
      groupId?: string;
      supersedes?: string[];
      /** Propose rather than store: invisible to recall until confirmed. */
      pending?: boolean;
      /** Confirms a proposed memory in place; false re-proposes it. */
      confirmPending?: boolean;
    } = {},
  ): Promise<MemoryItem> {
    const clean = text.trim();
    if (clean.length === 0) throw new Error("Memory text is empty");
    const now = Date.now();
    const kind = options.kind ?? "fact";
    // A narrower scope needs an owner, and the drawer does not know the bot or
    // group id. Resolving it here keeps one rule for both writers: the memory
    // is stamped with whoever the conversation points at, or it widens to the
    // account instead of becoming an item nobody can see.
    let scope: MemoryScope = options.scope ?? "account";
    let ownerConversationId = options.conversationId;
    let ownerBotId = options.botId;
    let ownerGroupId = options.groupId;
    if (scope !== "account" && !((scope === "conversation" && ownerConversationId) || (scope === "bot" && ownerBotId) || (scope === "group" && ownerGroupId))) {
      const viewer = await resolveMemoryViewer(options.conversationId ?? "", this.harness, this.context);
      const resolved = resolveWriteScope(scope, viewer);
      scope = resolved.scope;
      ownerConversationId = resolved.conversationId ?? ownerConversationId;
      ownerBotId = resolved.botId ?? ownerBotId;
      ownerGroupId = resolved.groupId ?? ownerGroupId;
    }
    const item: MemoryItem = {
      id: randomUUID(),
      text: clean,
      kind,
      scope,
      tags: [...new Set(tags.map((tag) => tag.trim()).filter(Boolean))],
      // Anything the account owner writes is knowledge now. A bot proposing one
      // arrives with pending: true from the extension tool, so this stays "user".
      source: options.pending === true ? "agent" : "user",
      confidence: confidenceFraction(options.confidence),
      createdAt: now,
      updatedAt: now,
      useCount: 0,
      revision: 1,
      ...(scope === "conversation" && ownerConversationId ? { conversationId: ownerConversationId } : {}),
      ...(scope === "bot" && ownerBotId ? { botId: ownerBotId } : {}),
      ...(scope === "group" && ownerGroupId ? { groupId: ownerGroupId } : {}),
    };
    await this.harness.commit(async (tx) => {
      const state = await tx.doc(MemoryDoc);
      const items = (state.items ??= []);
      const duplicate = items.find((candidate) => candidate.text.trim().toLowerCase() === item.text.toLowerCase());
      if (duplicate) {
        duplicate.updatedAt = now;
        duplicate.tags = [...new Set([...duplicate.tags, ...item.tags])];
        duplicate.kind = kind;
        duplicate.confidence = item.confidence;
        duplicate.revision += 1;
        if (options.confirmPending) delete duplicate.pending;
        item.id = duplicate.id;
      } else {
        items.push(item);
      }
      if (options.pending === true && item.pending === undefined) item.pending = true;
      if (options.supersedes !== undefined && options.supersedes.length > 0) {
        applySupersede(items, item.id, options.supersedes, now);
      }
    }, this.context);
    this.events.log("memory.added", { id: item.id, kind, scope, pending: item.pending === true });
    this.memorySearch.markDirty();
    // Mirror accepted memories into memlog; proposals wait for confirmation so
    // they never enter the long-term engine unreviewed.
    void this.mirrorMemoryToMemlog(item);
    return item;
  }

  async updateMemory(
    id: string,
    change: {
      text?: string;
      tags?: string[];
      kind?: MemoryKind;
      confidence?: number;
      validUntil?: number | null;
    },
  ): Promise<MemoryItem | undefined> {
    let updated: MemoryItem | undefined;
    let textChanged = false;
    await this.harness.commit(async (tx) => {
      const state = await tx.doc(MemoryDoc);
      const item = (state.items ?? []).find((candidate) => candidate.id === id);
      if (!item) return;
      if (change.text !== undefined) {
        const clean = change.text.trim();
        if (clean.length === 0) throw new Error("Memory text is empty");
        textChanged = clean !== item.text;
        item.text = clean;
      }
      if (change.tags !== undefined) item.tags = [...new Set(change.tags.map((tag) => tag.trim()).filter(Boolean))];
      if (change.kind !== undefined) item.kind = change.kind;
      if (change.confidence !== undefined) item.confidence = confidenceFraction(change.confidence);
      if (change.validUntil === null) delete item.validUntil;
      else if (change.validUntil !== undefined) item.validUntil = change.validUntil;
      item.updatedAt = Date.now();
      item.revision += 1;
      // `item` is a live overlay inside the transaction. A shallow spread
      // would leave `tags` pointing at the overlay, and serializing the
      // response after commit throws "Cannot use a settled overlay".
      updated = { ...item, tags: [...item.tags] };
    }, this.context);
    if (updated) this.memorySearch.markDirty();
    // A corrected memory replaces its memlog event: the old event is demoted
    // via --supersedes (memlog keeps the raw history), the new one is ranked.
    if (updated !== undefined && textChanged) {
      void this.mirrorMemoryToMemlog(updated, { supersedes: updated.memlogEventId, overwrite: true });
    }
    return updated;
  }

  async deleteMemory(id: string): Promise<boolean> {
    let removed = false;
    let removedEventId: string | undefined;
    await this.harness.commit(async (tx) => {
      const state = await tx.doc(MemoryDoc);
      const items = state.items ?? [];
      const index = items.findIndex((item) => item.id === id);
      if (index >= 0) {
        const [item] = items.splice(index, 1);
        removed = true;
        removedEventId = item?.memlogEventId;
      }
    }, this.context);
    if (removed) this.events.log("memory.deleted", { id });
    if (removed) this.memorySearch.markDirty();
    // Forgetting in nova retracts in memlog: the event leaves recall, the raw
    // append-only history stays for audit, exactly memlog's deletion contract.
    if (removed) void this.retractMemoryInMemlog(removedEventId);
    return removed;
  }

  /**
   * Appends one accepted memory to memlog's L2 and stamps the event id back
   * onto the item so recall can map hits and forget can retract them.
   *
   * Best-effort by contract: every failure path resolves quietly (the backend
   * already warns once), recall degrades to the built-in ranker, and the next
   * boot's warmMemlog retries whatever is still unmapped. Pending proposals are
   * never mirrored — only confirmed knowledge enters the long-term engine.
   */
  private async mirrorMemoryToMemlog(
    item: MemoryItem,
    options: { supersedes?: string; overwrite?: boolean } = {},
  ): Promise<void> {
    const memlog = this.memlogBackend;
    if (!memlog.enabled || item.pending === true) return;
    try {
      const eventId = await memlog.record({
        text: item.text,
        role: memlogRoleFor(item),
        weight: memlogWeightFor(item),
        sessionId: memlogSessionFor(item),
        ...(options.supersedes !== undefined ? { supersedes: options.supersedes } : {}),
      });
      if (eventId === undefined) return;
      await this.harness.commit(async (tx) => {
        const state = await tx.doc(MemoryDoc);
        const target = (state.items ?? []).find((candidate) => candidate.id === item.id);
        if (target === undefined) return;
        if (options.overwrite === true || target.memlogEventId === undefined) {
          target.memlogEventId = eventId;
        }
      }, this.context);
      this.memorySearch.markDirty();
    } catch {
      // Best-effort mirror; warmMemlog retries on the next boot.
    }
  }

  private async retractMemoryInMemlog(eventId: string | undefined): Promise<void> {
    const memlog = this.memlogBackend;
    if (!memlog.enabled || eventId === undefined) return;
    try {
      await memlog.retract(eventId, "removed from nova memory");
    } catch {
      // Best-effort; a stale id simply stays in memlog's history, unreferenced.
    }
  }

  /**
   * Boot-time memlog maintenance: mirror memories written before the backend
   * existed (capped per boot), then run memlog's gated sleep so new events are
   * searchable. Never throws; never blocks the caller in practice (fire-and-
   * forget at open()).
   */
  async warmMemlog(): Promise<void> {
    const memlog = this.memlogBackend;
    if (!memlog.enabled) return;
    try {
      const state = await this.harness.snapshot(MemoryDoc, this.context);
      const items = state?.items ?? [];
      const unmapped = items
        .filter((item) => item.memlogEventId === undefined && item.pending !== true)
        .slice(0, 500)
        .map((item) => ({ ...item, tags: [...item.tags] }));
      if (unmapped.length > 0) {
        await memlogMapQueue(
          unmapped,
          async (item) => {
            await this.mirrorMemoryToMemlog(item);
          },
          4,
        );
      }
      await memlog.sleepAuto();
    } catch {
      // Index maintenance is optional; recall works without it.
    }
  }

  /**
   * One heartbeat: decide whether anything is worth saying, and say it once.
   *
   * The decision is pure (`src/heartbeat.ts`); this method only gathers the
   * numbers and, when it fires, writes one unread notification. It starts no
   * model run, so a quiet day costs nothing.
   */
  /**
   * The numbers one heartbeat decision is made from.
   *
   * Gathered once so the firing path and the probe cannot disagree about what
   * "worth saying" means.
   */
  private async heartbeatInput(now: number): Promise<{ config: HeartbeatConfig; input: HeartbeatInput }> {
    const config: HeartbeatConfig = {
      enabled: this.config.heartbeatEnabled,
      intervalMs: this.config.heartbeatIntervalMs,
      quietStart: this.config.quietHoursStart,
      quietEnd: this.config.quietHoursEnd,
      dailyBudgetUsd: this.config.heartbeatDailyBudgetUsd,
    };
    const [brief, usage, notifications] = await Promise.all([
      this.brief(now),
      this.usageEntries(),
      this.harness.snapshot(NotificationsDoc, this.context),
    ]);
    const startOfDay = new Date(now);
    startOfDay.setHours(0, 0, 0, 0);
    const spentTodayUsd = usage
      .filter((entry) => entry.at >= startOfDay.getTime())
      .reduce((sum, entry) => sum + entry.costUsd, 0);
    const lastHeartbeatAt = Math.max(
      0,
      ...(notifications?.items ?? [])
        .filter((item) => item.id.startsWith("heartbeat:"))
        .map((item) => item.createdAt),
    );
    return {
      config,
      input: {
        now,
        remindersDue: brief.reminders.filter((item) => item.dueAt <= now).length,
        approvalsPending: brief.waiting.approvals,
        memoryPending: brief.waiting.memories,
        routinesFailed: brief.routines.filter(
          (item) => item.lastStatus === "failed" || item.lastStatus === "unanswered",
        ).length,
        spentTodayUsd,
        lastHeartbeatAt,
      },
    };
  }

  /**
   * One heartbeat: decide whether anything is worth saying, and say it once.
   *
   * The decision is pure (`src/heartbeat.ts`); this method only gathers the
   * numbers and, when it fires, writes one unread notification. It starts no
   * model run, so a quiet day costs nothing.
   */
  async scanStalledWork(now = Date.now()): Promise<WatchdogVerdict[]> {
    const [goalsState, handoffs] = await Promise.all([
      this.harness.snapshot(GoalsDoc, this.context),
      this.handoffs.list().catch(() => []),
    ]);
    const watched = [
      ...(goalsState?.items ?? [])
        .filter((goal) => goal.status === "active")
        .map((goal) => ({
          id: goal.id,
          kind: "goal" as const,
          status: "running" as const,
          lastCheckpointAt: goal.updatedAt,
        })),
      ...handoffs
        .filter((row) => row.status === "running")
        .map((row) => ({
          id: row.id,
          kind: "handoff" as const,
          status: "running" as const,
          lastCheckpointAt: row.createdAt,
        })),
    ];
    const verdicts = scanWatchdog(watched, now);
    for (const verdict of verdicts) {
      this.events.log("watchdog.stalled", {
        id: verdict.id,
        kind: verdict.kind,
        action: verdict.action,
        reason: verdict.reason,
        idleMs: verdict.idleMs,
      });
    }
    return verdicts;
  }

  async dreamConversation(rawId: string, now = Date.now()): Promise<{ proposed: number }> {
    const page = await this.messages(rawId, undefined, 80);
    const entries: DreamTranscriptEntry[] = [];
    for (const rawEntry of page.entries) {
      if (!rawEntry || typeof rawEntry !== "object") continue;
      const entry = rawEntry as { id?: unknown; kind?: unknown; model?: Array<{ content?: unknown }>; createdAt?: unknown };
      if (entry.kind !== "pi.user") continue;
      const msg = entry.model?.[0];
      const text =
        typeof msg?.content === "string"
          ? msg.content
          : Array.isArray(msg?.content)
            ? msg.content
                .filter((b): b is { type: string; text?: string } => Boolean(b && typeof b === "object"))
                .map((b) => (b.type === "text" && typeof b.text === "string" ? b.text : ""))
                .join("\n")
            : "";
      if (!text.trim()) continue;
      entries.push({
        id: String(entry.id ?? ""),
        role: "user",
        text,
        createdAt: typeof entry.createdAt === "number" ? entry.createdAt : now,
      });
    }
    if (entries.length === 0) return { proposed: 0 };

    const snapshot = await this.harness.snapshot(MemoryDoc, this.context);
    const proposals = extractDreamProposals(rawId, entries, snapshot?.items ?? [], { now });
    if (proposals.length === 0) return { proposed: 0 };

    let proposed = 0;
    await this.harness.commit(async (tx) => {
      const doc = await tx.doc(MemoryDoc);
      const items = (doc.items ??= []);
      for (const proposal of proposals) {
        const applied = applyDreamProposal(items, proposal, now);
        if (applied.ok) proposed += 1;
      }
    }, this.context);
    if (proposed > 0) {
      this.events.log("memory.dream", { conversationId: rawId, proposed });
    }
    return { proposed };
  }

  async heartbeat(now = Date.now()): Promise<{ fired: boolean; reason: string }> {
    const startedAt = Date.now();
    await this.scanStalledWork(now).catch(() => undefined);
    const { config, input } = await this.heartbeatInput(now);
    if (!config.enabled) return { fired: false, reason: "heartbeat disabled" };

    const decision = decideHeartbeat(input, config);
    if (!decision.fire) return { fired: false, reason: decision.reason };

    await this.harness.commit(async (tx) => {
      const doc = await tx.doc(NotificationsDoc);
      const id = `heartbeat:${now}`;
      if (doc.items.some((item) => item.id === id)) return;
      doc.items.unshift({
        id,
        text: heartbeatLine(input),
        dueAt: now,
        createdAt: now,
        conversationId: "",
        read: false,
      });
      if (doc.items.length > 50) doc.items.length = 50;
    }, this.context);
    this.events.log("heartbeat.fired", { worth: decision.worth, reason: decision.reason });
    void this.tracer.emit({
      name: "nova.heartbeat",
      startTimeMs: startedAt,
      endTimeMs: Date.now(),
      status: "ok",
      attributes: { "heartbeat.worth": decision.worth, "heartbeat.reason": decision.reason },
    });
    return { fired: true, reason: decision.reason };
  }

  /**
   * A read-only probe of the heartbeat: what it would decide right now, and why.
   *
   * The settings panel can say "next check in N minutes" without running one, and
   * an operator can see the budget and quiet hours the process actually carries.
   */
  async heartbeatStatus(now = Date.now()): Promise<{
    enabled: boolean;
    intervalMs: number;
    quietHours: { start: number; end: number };
    dailyBudgetUsd: number;
    spentTodayUsd: number;
    lastHeartbeatAt: number;
    decision: { fire: boolean; reason: string };
  }> {
    const { config, input } = await this.heartbeatInput(now);
    const decision = decideHeartbeat(input, config);
    return {
      enabled: config.enabled,
      intervalMs: config.intervalMs,
      quietHours: { start: config.quietStart, end: config.quietEnd },
      dailyBudgetUsd: config.dailyBudgetUsd,
      spentTodayUsd: input.spentTodayUsd,
      lastHeartbeatAt: input.lastHeartbeatAt,
      decision: { fire: decision.fire, reason: decision.reason },
    };
  }

  /**
   * Today's brief: the four things a proactive assistant owes the owner.
   *
   * Composed from committed state only — due reminders, active goals with their
   * progress, routines that ran in the last day, and what is waiting for a
   * decision. No model call, so opening it costs nothing; that is the point of
   * making the brief a projection rather than a generated message.
   */
  async brief(now = Date.now()): Promise<{
    at: number;
    reminders: Array<{ id: string; text: string; dueAt: number }>;
    goals: Array<{ id: string; title: string; progress: ReturnType<typeof progressOf>; status: string }>;
    routines: Array<{ id: string; title: string; lastRunAt: number; lastStatus: string }>;
    waiting: { approvals: number; memories: number };
  }> {
    const [remindersState, goalsState, routinesState, approvalsState, memoryState] = await Promise.all([
      this.harness.snapshot(RemindersDoc, this.context),
      this.harness.snapshot(GoalsDoc, this.context),
      this.harness.snapshot(RoutinesDoc, this.context),
      this.harness.snapshot(ApprovalsDoc, this.context),
      this.harness.snapshot(MemoryDoc, this.context),
    ]);
    const dayAhead = now + 24 * 60 * 60_000;
    const dayBehind = now - 24 * 60 * 60_000;
    return {
      at: now,
      reminders: (remindersState?.items ?? [])
        .filter((item) => item.status === "scheduled" && item.dueAt <= dayAhead)
        .sort((a, b) => a.dueAt - b.dueAt)
        .map((item) => ({ id: item.id, text: item.text, dueAt: item.dueAt })),
      goals: (goalsState?.items ?? [])
        .filter((goal) => goal.status === "active" || goal.status === "paused")
        .map((goal) => ({ id: goal.id, title: goal.title, progress: progressOf(goal), status: goal.status })),
      routines: (routinesState?.items ?? [])
        .filter((item) => item.lastRunAt !== undefined && item.lastRunAt >= dayBehind)
        .map((item) => ({
          id: item.id,
          title: item.title,
          lastRunAt: item.lastRunAt as number,
          lastStatus: item.lastStatus ?? "unknown",
        })),
      waiting: {
        approvals: (approvalsState?.items ?? []).filter((item) => item.status === "pending").length,
        memories: (memoryState?.items ?? []).filter((item) => item.pending === true).length,
      },
    };
  }

  /**
   * Account memory grouped the way a person thinks about themselves.
   *
   * The drawer answers "what does the assistant know about me" with three
   * groups — people, preferences, projects — rather than a flat kind list,
   * because those are the three a user actually curates. Only `account` scope
   * appears: a bot's private procedure is not part of "about me".
   */
  async memoryAbout(): Promise<{
    person: MemoryItem[];
    preference: MemoryItem[];
    project: MemoryItem[];
    other: MemoryItem[];
  }> {
    const state = await this.harness.snapshot(MemoryDoc, this.context);
    const items = (state?.items ?? []).filter(
      (item) => item.scope === "account" && item.pending !== true && !isMemoryExpired(item),
    );
    const sorted = [...items].sort((a, b) => b.updatedAt - a.updatedAt);
    return {
      person: sorted.filter((item) => item.kind === "person"),
      preference: sorted.filter((item) => item.kind === "preference"),
      project: sorted.filter((item) => item.kind === "project"),
      other: sorted.filter((item) => !["person", "preference", "project"].includes(item.kind)),
    };
  }

  /**
   * Confirms a proposed memory, or rejects it.
   *
   * Accepting clears `pending` in place, so recall starts returning the memory on
   * the next turn without the id changing. Rejecting deletes it: a proposal the
   * owner refused should not linger in the store where a later migration or
   * export would resurrect it.
   */
  async decideMemoryProposal(id: string, accept: boolean): Promise<{ status: "accepted" | "rejected" | "unknown" }> {
    // A holder, not lets: assignments inside the commit callback are invisible
    // to control-flow narrowing, and the post-commit branches below must see
    // the values the callback wrote.
    const decision: {
      status: "accepted" | "rejected" | "unknown";
      accepted?: MemoryItem;
      rejectedEventId?: string;
    } = { status: "unknown" };
    await this.harness.commit(async (tx) => {
      const state = await tx.doc(MemoryDoc);
      const items = state.items ?? [];
      const index = items.findIndex((item) => item.id === id);
      if (index < 0) return;
      const item = items[index];
      if (!item) return;
      if (accept) {
        delete item.pending;
        item.updatedAt = Date.now();
        item.revision += 1;
        decision.status = "accepted";
        // Snapshot the live overlay: it settles when the commit ends.
        decision.accepted = { ...item, tags: [...item.tags] };
      } else {
        decision.rejectedEventId = item.memlogEventId;
        items.splice(index, 1);
        decision.status = "rejected";
      }
    }, this.context);
    const status = decision.status;
    if (status !== "unknown") {
      this.events.log(accept ? "memory.accepted" : "memory.rejected", { id });
      this.memorySearch.markDirty();
    }
    if (status === "accepted" && decision.accepted !== undefined) {
      void this.mirrorMemoryToMemlog(decision.accepted);
    }
    if (status === "rejected") void this.retractMemoryInMemlog(decision.rejectedEventId);
    return { status };
  }

  /** Everything the account remembers, for a user-owned backup. */
  async exportMemory(): Promise<MemoryExport> {
    const state = await this.harness.snapshot(MemoryDoc, this.context);
    return exportMemory(state?.items ?? []);
  }

  /**
   * Import memories from a user file. Text is deduplicated against what the
   * account already knows, so importing the same export twice is harmless.
   */
  async importMemory(input: unknown): Promise<MemoryImportResult> {
    const { entries, errors } = parseMemoryExport(input);
    const result: MemoryImportResult = { imported: 0, skipped: 0, items: [], errors };
    if (entries.length === 0) return result;
    const now = Date.now();
    const added: MemoryItem[] = [];
    const addedSnapshots: MemoryItem[] = [];
    await this.harness.commit(async (tx) => {
      const state = await tx.doc(MemoryDoc);
      const items = (state.items ??= []);
      const known = new Set(items.map((item) => item.text.trim().toLowerCase()));
      for (const entry of entries) {
        const key = entry.text.toLowerCase();
        if (known.has(key)) {
          result.skipped += 1;
          continue;
        }
        known.add(key);
        const item: MemoryItem = {
          id: randomUUID(),
          text: entry.text,
          kind: entry.kind,
          scope: entry.scope,
          tags: entry.tags,
          source: entry.source ?? "import",
          confidence: entry.confidence,
          createdAt: now,
          updatedAt: now,
          useCount: 0,
          revision: 1,
        };
        items.push(item);
        added.push(item);
        addedSnapshots.push({ ...item, tags: [...item.tags] });
      }
    }, this.context);
    result.imported = added.length;
    result.items = added;
    if (added.length > 0) {
      this.events.log("memory.imported", { count: added.length, skipped: result.skipped });
      this.memorySearch.markDirty();
      void memlogMapQueue(
        addedSnapshots,
        async (item) => {
          await this.mirrorMemoryToMemlog(item);
        },
        4,
      );
    }
    return result;
  }

  async reminders(): Promise<{ items: ReminderItem[] }> {
    const state = await this.harness.snapshot(RemindersDoc, this.context);
    return {
      items: [...(state?.items ?? [])].sort((a, b) => {
        const aTime = a.status === "scheduled" ? a.dueAt : (a.firedAt ?? a.dueAt);
        const bTime = b.status === "scheduled" ? b.dueAt : (b.firedAt ?? b.dueAt);
        return bTime - aTime;
      }),
    };
  }

  async addReminder(rawId: string, text: string, dueAt: number): Promise<ReminderItem> {
    const conv = await this.conversation(rawId);
    const clean = text.trim();
    if (clean.length === 0) throw new Error("Reminder text is empty");
    const now = Date.now();
    if (!Number.isFinite(dueAt) || dueAt <= now) throw new Error("Reminder time must be in the future");
    const input: ReminderInput = { id: randomUUID(), text: clean, dueAt, createdAt: now };
    const item = await this.harness.commit(async (tx) => {
      const taskId = await tx.createTask(ReminderTask, input, {
        ownership: { kind: "conversation" },
        conversationId: conv.id,
        background: true,
      });
      const doc = await tx.doc(RemindersDoc);
      const row: ReminderItem = { id: input.id, taskId: String(taskId), text: clean, dueAt, createdAt: now, status: "scheduled" };
      doc.items.push(row);
      return row;
    }, this.context);
    await this.updateMeta(rawId, (meta) => {
      meta.updatedAt = now;
    });
    return item;
  }

  async cancelReminder(id: string): Promise<boolean> {
    let cancelled = false;
    await this.harness.commit(async (tx) => {
      const doc = await tx.doc(RemindersDoc);
      const item = doc.items.find((candidate) => candidate.id === id);
      if (item && item.status === "scheduled") {
        item.status = "cancelled";
        cancelled = true;
      }
    }, this.context);
    return cancelled;
  }

  async routines(): Promise<{ items: RoutineItem[] }> {
    const state = await this.harness.snapshot(RoutinesDoc, this.context);
    return {
      items: [...(state?.items ?? [])].sort((a, b) => {
        const aTime = a.status === "active" ? (a.nextRunAt ?? Number.MAX_SAFE_INTEGER) : (a.lastRunAt ?? a.createdAt);
        const bTime = b.status === "active" ? (b.nextRunAt ?? Number.MAX_SAFE_INTEGER) : (b.lastRunAt ?? b.createdAt);
        return aTime - bTime;
      }),
    };
  }

  async addRoutine(
    rawId: string,
    title: string,
    prompt: string,
    schedule: RoutineSchedule,
  ): Promise<RoutineItem> {
    const conv = await this.conversation(rawId);
    const now = Date.now();
    const cleanTitle = title.trim();
    const cleanPrompt = prompt.trim();
    if (cleanTitle.length === 0) throw new Error("Routine title is empty");
    if (cleanPrompt.length === 0) throw new Error("Routine prompt is empty");
    const problem = validateSchedule(schedule, now);
    if (problem) throw new Error(problem);
    const firstRunAt = nextRunAt(schedule, now + 1_000);
    if (firstRunAt === undefined) throw new Error("Could not compute the first run");
    const input: RoutineInput = {
      id: randomUUID(),
      conversationId: Number(conv.id),
      title: cleanTitle,
      prompt: cleanPrompt,
      schedule,
      createdAt: now,
      firstRunAt,
    };
    const row = await this.harness.commit(async (tx) => {
      const taskId = await tx.createTask(RoutineTask, input, {
        ownership: { kind: "conversation" },
        conversationId: conv.id,
        background: true,
      });
      const doc = await tx.doc(RoutinesDoc);
      const routine: RoutineItem = {
        id: input.id,
        taskId: String(taskId),
        conversationId: String(conv.id),
        title: input.title,
        prompt: input.prompt,
        schedule,
        status: "active",
        createdAt: now,
        nextRunAt: firstRunAt,
      };
      doc.items.push(routine);
      return routine;
    }, this.context);
    await this.updateMeta(rawId, (meta) => {
      meta.updatedAt = now;
    });
    return row;
  }

  async cancelRoutine(id: string): Promise<boolean> {
    let taskId: string | undefined;
    let cancelled = false;
    await this.harness.commit(async (tx) => {
      const doc = await tx.doc(RoutinesDoc);
      const item = doc.items.find((candidate) => candidate.id === id);
      if (item && item.status === "active") {
        item.status = "cancelled";
        taskId = item.taskId;
        cancelled = true;
      }
    }, this.context);
    if (cancelled && taskId !== undefined) {
      const numeric = Number(taskId);
      if (Number.isInteger(numeric)) {
        await this.harness.abortTask(numeric as TaskId, this.context).catch(() => undefined);
      }
    }
    return cancelled;
  }

  async approvals(): Promise<{ items: ApprovalItem[]; sessionAllowlist: string[] }> {
    const state = await this.harness.snapshot(ApprovalsDoc, this.context);
    // A delegated turn parks in the receiver's session, where the person is not
    // looking. Tag those rows with the bot that asked, so the approval bar in
    // the caller's conversation says why an unfamiliar session is asking.
    const sessions = await this.harness.snapshot(BotSessionsDoc, this.context) as
      | { items: Array<{ conversationId: string; botId: string }> }
      | undefined;
    const viaBot = new Map((sessions?.items ?? []).map((item) => [item.conversationId, item.botId] as const));
    const order = { pending: 0, allowed: 1, denied: 2, expired: 3 };
    return {
      items: [...(state?.items ?? [])]
        .sort((a, b) => order[a.status] - order[b.status] || b.createdAt - a.createdAt)
        .map((item): ApprovalItem => {
          const botId = viaBot.get(item.conversationId);
          return botId ? { ...item, viaBotId: botId } : item;
        }),
      // What the owner has already trusted for this process, so the settings
      // drawer can show and revoke it.
      sessionAllowlist: this.policy.sessionAllowlist(),
    };
  }

  /**
   * Decides one approval, optionally trusting the tool further.
   *
   * The ladder is: `once` (this call), `session` (until the process exits), and
   * `always` (a permanent rule in `policy.json`, tagged with the approval that
   * created it). `always` is refused for the categories the plan calls high
   * risk — deleting, sending out, spending — because a permanent grant for those
   * is the failure mode the approval exists to prevent.
   */
  async decideApproval(
    id: string,
    allow: boolean,
    scope: "once" | "session" | "always" = "once",
    expectedActionId?: string,
  ): Promise<{ status: string; trusted?: string }> {
    const state = await this.harness.snapshot(ApprovalsDoc, this.context);
    const item = state?.items.find((candidate) => candidate.id === id);
    if (!item) throw new NotFoundError("Unknown approval");
    if (item.status !== "pending") throw new Error(`Approval is already ${item.status}`);
    const actualActionId = computeApprovalActionId(item.tool, item.summary, item.arguments);
    if (item.actionId && item.actionId !== actualActionId) {
      throw new HttpError(409, "Approval action hash mismatch");
    }
    if (expectedActionId && expectedActionId !== actualActionId) {
      throw new HttpError(409, "Approval action hash mismatch");
    }
    const result = await this.harness.signal(Number(item.taskId) as TaskId, ApprovalDecision, id, { allow }, this.context);
    let status: ApprovalItem["status"] = allow ? "allowed" : "denied";
    if (result === "closed" || result === "not_found") status = "expired";
    await this.harness.commit(async (tx) => {
      const doc = await tx.doc(ApprovalsDoc);
      const row = doc.items.find((candidate) => candidate.id === id);
      if (row && row.status === "pending") {
        row.status = status;
        row.decidedAt = Date.now();
      }
    }, this.context);
    let trusted: string | undefined;
    if (allow && scope !== "once") {
      if (scope === "always" && HIGH_RISK_TOOLS.has(item.tool)) {
        throw new HttpError(400, `"${item.tool}" may not be allowed permanently`);
      }
      if (scope === "session") {
        this.policy.allowForSession(item.tool);
        trusted = item.tool;
      } else {
        await this.policy.allowAlways(item.tool, `approval#${id}`);
        trusted = item.tool;
      }
      this.events.log("policy.trusted", { tool: item.tool, scope, approvalId: id });
    }
    return { status, ...(trusted !== undefined ? { trusted } : {}) };
  }

  async notifications(): Promise<unknown> {
    return (await this.harness.snapshot(NotificationsDoc, this.context)) ?? { items: [] };
  }

  async markNotificationsRead(): Promise<void> {
    await this.harness.commit(async (tx) => {
      const doc = await tx.doc(NotificationsDoc);
      for (const item of doc.items) item.read = true;
    }, this.context);
  }

  /**
   * Spend by run, with the dimensions a report needs.
   *
   * The session counters from the harness stay authoritative for totals; the
   * ledger adds which source and which model produced them, which those counters
   * cannot say.
   */
  async usage(): Promise<{ session: unknown; ledger: UsageSummary }> {
    const [session, state] = await Promise.all([
      this.harness.usage(this.context),
      this.harness.snapshot(UsageDoc, this.context),
    ]);
    return { session, ledger: summarizeUsage(state?.items ?? []) };
  }

  /** One entry by run key, for the tests that assert a turn was charged. */
  async usageEntries(): Promise<UsageEntry[]> {
    const state = await this.harness.snapshot(UsageDoc, this.context);
    return [...(state?.items ?? [])];
  }

  async feedbackForChat(rawId: string, limit = 1_000): Promise<FeedbackItem[]> {
    const id = asConversationId(rawId);
    await this.conversation(rawId);
    return this.feedback.list(Number(id), limit);
  }

  async feedbackItems(limit = 5_000): Promise<FeedbackItem[]> {
    return this.feedback.listAll(limit);
  }

  async feedbackCounts(): Promise<Awaited<ReturnType<FeedbackService["counts"]>>> {
    return this.feedback.counts();
  }

  async setMessageFeedback(rawId: string, entryId: number, input: Omit<FeedbackInput, "conversationId" | "entryId">): Promise<FeedbackItem> {
    const id = asConversationId(rawId);
    await this.conversation(rawId);
    return this.feedback.set({ ...input, conversationId: Number(id), entryId });
  }

  async retryFeedbackExport(): Promise<number> {
    return this.feedback.retryFailed();
  }

  /**
   * The activity inbox: approvals, proposed memories, failed routines, stalled
   * goals, unread notifications.
   *
   * A projection, not a queue: every item already exists as committed state, and
   * the only stored decisions are the owner's own (done and snoozed). That is why
   * there is no inbox writer to keep in sync with the store it summarizes.
   */
  async inbox(): Promise<{ items: InboxItem[]; count: number; brief: Awaited<ReturnType<AgentHost["brief"]>> }> {
    const [approvalsState, memoryState, notificationsState, routinesState, goalsState, inboxState, handoffsRows] =
      await Promise.all([
        this.harness.snapshot(ApprovalsDoc, this.context),
        this.harness.snapshot(MemoryDoc, this.context),
        this.harness.snapshot(NotificationsDoc, this.context),
        this.harness.snapshot(RoutinesDoc, this.context),
        this.harness.snapshot(GoalsDoc, this.context),
        this.harness.snapshot(InboxDoc, this.context),
        this.handoffs.list(),
      ]);
    const items = buildInbox(
      {
        approvals: approvalsState?.items ?? [],
        memoryPending: (memoryState?.items ?? [])
          .filter((item) => item.pending === true)
          .map((item) => ({ id: item.id, text: item.text, kind: item.kind, scope: item.scope, createdAt: item.createdAt })),
        notifications: notificationsState?.items ?? [],
        routines: routinesState?.items ?? [],
        goals: goalsState?.items ?? [],
        handoffs: handoffsRows ?? [],
      },
      (inboxState as InboxState | undefined) ?? { done: {}, snoozed: {} },
    );
    // The brief rides along so both bootstrap and `/api/inbox` answer with one
    // shape; a caller cannot get a list without the line that summarises it.
    return { items, count: items.length, brief: await this.brief() };
  }

  /** Marks one inbox item done, or snoozes it until `until`. */
  async decideInbox(id: string, action: "done" | "snooze", until?: number): Promise<{ status: "done" | "snoozed" }> {
    await this.harness.commit(async (tx) => {
      const state = (await tx.doc(InboxDoc)) as InboxState;
      if (action === "done") {
        state.done[id] = Date.now();
        delete state.snoozed[id];
        // Done on a reminder means the owner read it: leaving the underlying
        // notification unread would make the badge disagree with the list.
        if (id.startsWith("notification:")) {
          const notifications = await tx.doc(NotificationsDoc);
          const row = notifications.items.find((item) => item.id === id.slice("notification:".length));
          if (row) row.read = true;
        }
      } else {
        state.snoozed[id] = until ?? Date.now() + 60 * 60_000;
        delete state.done[id];
      }
      // Bound both maps so a long-lived account cannot grow them without limit.
      const cap = (map: Record<string, number>, max: number) => {
        const entries = Object.entries(map).sort((a, b) => b[1] - a[1]).slice(0, max);
        for (const key of Object.keys(map)) delete map[key];
        for (const [key, value] of entries) map[key] = value;
      };
      cap(state.done, 500);
      cap(state.snoozed, 200);
    }, this.context);
    return { status: action === "done" ? "done" : "snoozed" };
  }

  async ensureChannelConversation(channelId: ChannelId, title: string): Promise<string> {
    const links = await this.harness.snapshot(ChannelLinksDoc, this.context);
    const existing = links?.items.find((item) => item.channelId === channelId);
    if (existing) {
      const conversation = await this.harness.conversation(Number(existing.conversationId) as ConversationId, this.context);
      if (conversation) {
        const now = Date.now();
        await this.harness.commit(async (tx) => {
          const doc = await tx.doc(ChannelLinksDoc);
          const row = doc.items.find((item) => item.channelId === channelId);
          if (row) row.updatedAt = now;
        }, this.context);
        return existing.conversationId;
      }
    }
    const summary = await this.createChat(title);
    const now = Date.now();
    await this.harness.commit(async (tx) => {
      const doc = await tx.doc(ChannelLinksDoc);
      const row: ChannelLinkItem = {
        channelId,
        conversationId: summary.id,
        title,
        createdAt: now,
        updatedAt: now,
      };
      const index = doc.items.findIndex((item) => item.channelId === channelId);
      if (index >= 0) doc.items[index] = row;
      else doc.items.push(row);
    }, this.context);
    this.events.log("channel.linked", { channel: channelId, conversationId: summary.id });
    return summary.id;
  }

  async channelLinks(): Promise<ChannelLinkItem[]> {
    const state = await this.harness.snapshot(ChannelLinksDoc, this.context);
    return [...(state?.items ?? [])];
  }

  // ---- bots and groups -----------------------------------------------------

  /**
   * Bot and group logic lives in `host/bots.ts`; these methods keep the public
   * surface the routes and the channel manager already use.
   *
   * The service reads the harness directly, so there is still exactly one writer
   * and one commit boundary per operation.
   */
  async bots(): Promise<BotItem[]> {
    return this.botService.bots();
  }

  async createBot(body: Record<string, unknown>): Promise<BotItem> {
    return this.botService.createBot(body);
  }

  async updateBot(rawId: string, body: Record<string, unknown>): Promise<BotItem> {
    return this.botService.updateBot(rawId, body);
  }

  async deleteBot(rawId: string): Promise<void> {
    await this.botService.deleteBot(rawId);
    await this.executionRouter.destroyBot(rawId, { removeVolume: false }).catch(() => undefined);
  }

  botComputerStatus(botId?: string) {
    return this.executionRouter.statusFor(botId);
  }

  async conversationBot(rawId: string): Promise<BotItem | undefined> {
    return this.botService.conversationBot(rawId);
  }

  async bindConversationBot(rawId: string, botId: string | undefined): Promise<void> {
    return this.botService.bindConversationBot(rawId, botId);
  }

  async groups(): Promise<BotGroupItem[]> {
    return this.botService.groups();
  }

  async createGroup(body: Record<string, unknown>): Promise<BotGroupItem> {
    return this.botService.createGroup(body);
  }

  async updateGroup(rawId: string, body: Record<string, unknown>): Promise<BotGroupItem> {
    return this.botService.updateGroup(rawId, body);
  }

  async deleteGroup(rawId: string): Promise<void> {
    return this.botService.deleteGroup(rawId);
  }

  async conversationGroup(rawId: string): Promise<BotGroupItem | undefined> {
    return this.botService.conversationGroup(rawId);
  }

  /** Resolves a bot id, throwing when it is not this account's. */
  async requireBot(rawId: string): Promise<BotItem> {
    const bot = await this.botService.requireBot(rawId);
    if (!bot) throw new NotFoundError("Unknown bot");
    return bot;
  }

  async resolveChannelAgent(agentId: string): Promise<{ kind: "bot" | "group"; id: string; name: string } | undefined> {
    return this.botService.resolveChannelAgent(agentId);
  }

  async applyChannelAgent(
    conversationId: string,
    agent: { kind: "bot" | "group"; id: string },
  ): Promise<void> {
    return this.botService.applyChannelAgent(conversationId, agent);
  }

  async bindConversationGroup(rawId: string, groupId: string | undefined): Promise<void> {
    return this.botService.bindConversationGroup(rawId, groupId);
  }

  async routeGroupMessage(rawId: string, text: string): Promise<string> {
    return this.botService.routeGroupMessage(rawId, text);
  }

  // ---- goals -------------------------------------------------------------

  async goals(): Promise<{ items: GoalItem[] }> {
    const state = await this.harness.snapshot(GoalsDoc, this.context);
    const now = Date.now();
    const order = { active: 0, paused: 1, done: 2, failed: 3, cancelled: 4 };
    const items = [...(state?.items ?? [])].sort(
      (a, b) => order[a.status] - order[b.status] || b.updatedAt - a.updatedAt,
    );
    return {
      items: items.map((item) => ({
        ...item,
        // Progress and budget are derived; compute them here so clients do not
        // have to reimplement the rules.
        ...{ progress: progressOf(item), budget: item.budget, ...budgetState(item, now) },
      })),
    };
  }

  async createGoal(
    input: { title: string; objective: string; criteria?: string[]; turns?: number; minutes?: number; conversationId?: string },
  ): Promise<GoalItem> {
    const now = Date.now();
    const state = await this.harness.snapshot(GoalsDoc, this.context);
    const active = (state?.items ?? []).filter((item) => item.status === "active" || item.status === "paused");
    if (active.length >= MAX_GOALS) throw new Error(`Too many active goals (limit ${MAX_GOALS}).`);
    const criteria = (input.criteria ?? []).map((text) => text.trim()).filter((text) => text.length > 0);
    if (criteria.length > MAX_CRITERIA) throw new Error(`At most ${MAX_CRITERIA} criteria are allowed.`);
    const goal = createGoal(
      {
        title: input.title,
        objective: input.objective,
        criteria,
        budget: {
          ...(input.turns !== undefined ? { turns: input.turns } : {}),
          ...(input.minutes !== undefined ? { minutes: input.minutes } : {}),
        },
        conversationId: input.conversationId,
      },
      { id: randomUUID(), now },
    );
    await this.harness.commit(async (tx) => {
      const doc = await tx.doc(GoalsDoc);
      if (doc.items.some((item) => item.id === goal.id)) return;
      doc.items.push(goal);
      await this.appendGoalEntry(tx, goal, now);
    }, this.context);
    this.events.log("goal.created", { id: goal.id, criteria: goal.criteria.length });
    return goal;
  }

  /**
   * Append the goal marker to the conversation that owns the goal, when that
   * conversation still exists. Called inside the same commit as the goal write,
   * so the transcript and the goal document cannot disagree.
   */
  private async appendGoalEntry(tx: Tx, goal: GoalItem, now: number): Promise<void> {
    if (goal.conversationId === undefined) return;
    const raw = Number(goal.conversationId);
    if (!Number.isInteger(raw) || raw <= 0) return;
    const conversationId = raw as ConversationId;
    const conversation = await tx.conversation(conversationId);
    if (!conversation) return;
    await tx.appendEntry(GoalEntry, conversationId, {
      data: {
        id: goal.id,
        title: goal.title,
        at: now,
        status: goal.status,
        ...(goal.note !== undefined ? { note: goal.note } : {}),
      },
    });
  }

  private async mutateGoal(
    id: string,
    change: (goal: GoalItem) => GoalItem,
    options: { announce?: boolean } = {},
  ): Promise<GoalItem> {
    let updated: GoalItem | undefined;
    await this.harness.commit(async (tx) => {
      const doc = await tx.doc(GoalsDoc);
      const goal = doc.items.find((item) => item.id === id);
      if (!goal) return;
      const previousStatus = goal.status;
      const next = change(goal);
      Object.assign(goal, next);
      if (options.announce && goal.status !== previousStatus) {
        await this.appendGoalEntry(tx, goal, Date.now());
      }
      // The commit overlay is released once the transaction settles, so any
      // reference into the document becomes unreadable afterwards. Snapshot the
      // value into plain objects while the overlay is still open.
      updated = cloneGoal(goal);
    }, this.context);
    if (!updated) throw new NotFoundError("Unknown goal");
    return updated;
  }

  async toggleGoalCriterion(id: string, criterionId: string, done: boolean): Promise<GoalItem> {
    return this.mutateGoal(id, (goal) => toggleCriterion(goal, criterionId, done, Date.now()));
  }

  async addGoalEvidence(id: string, text: string, kind: "note" | "link" | "file" | "check" = "note"): Promise<GoalItem> {
    return this.mutateGoal(id, (goal) => {
      const state = goal.evidence.length;
      if (state >= MAX_EVIDENCE) throw new Error(`At most ${MAX_EVIDENCE} evidence items are allowed.`);
      return addEvidence(goal, { id: randomUUID(), text, kind, at: Date.now() });
    });
  }

  async setGoalStatus(id: string, status: GoalStatus, note?: string): Promise<GoalItem> {
    if (!GOAL_STATUSES.includes(status)) throw new Error(`Unknown goal status: ${status}`);
    const updated = await this.mutateGoal(id, (goal) => setStatus(goal, status, Date.now(), note), {
      announce: true,
    });
    this.events.log("goal.status", { id, status });
    return updated;
  }

  async deleteGoal(id: string): Promise<boolean> {
    let removed = false;
    await this.harness.commit(async (tx) => {
      const doc = await tx.doc(GoalsDoc);
      const index = doc.items.findIndex((item) => item.id === id);
      if (index >= 0) {
        doc.items.splice(index, 1);
        removed = true;
      }
    }, this.context);
    if (removed) this.events.log("goal.deleted", { id });
    return removed;
  }

  // ---- flight recorder ---------------------------------------------------

  /**
   * The whole conversation as a timeline, for the Flight Recorder drawer.
   * Entry IDs are not contiguous (compaction and forks leave holes), so this
   * pages by exclusive bounds rather than by arithmetic on IDs.
   */
  async timeline(rawId: string, limit = 2_000): Promise<Timeline & { conversation: ConversationSummary }> {
    const conv = await this.conversation(rawId);
    const id = asConversationId(rawId);
    const chats = await this.harness.snapshot(ChatsDoc, this.context);
    const meta = chats?.items.find((item) => item.id === String(id));
    const summary = meta ? await this.summary(meta) : undefined;
    if (!summary) throw new NotFoundError("Unknown conversation");
    const pageSize = 200;
    const entries: unknown[] = [];
    let cursor: number | undefined;
    while (entries.length < limit) {
      const query = {
        order: "descending" as const,
        ...(cursor !== undefined ? { maxEntryId: (cursor - 1) as EntryId } : {}),
      };
      const page = await conv.entries(query, Math.min(pageSize, limit - entries.length), undefined, this.context);
      if (page.items.length === 0) break;
      entries.push(...page.items);
      cursor = page.items[page.items.length - 1]?.id;
      if (page.next === undefined || cursor === undefined) break;
    }
    entries.reverse();
    const timeline = buildTimeline(entries as never[]);
    return { ...timeline, conversation: summary };
  }

  /**
   * Fork a conversation at one entry. The child inherits history up to and
   * including that entry; it is a separate conversation with its own transcript,
   * so the original is never mutated.
   */
  async forkChat(rawId: string, atEntryId: number, title?: string): Promise<ConversationSummary> {
    const conv = await this.conversation(rawId);
    const parent = await conv.entries({ order: "ascending" }, 1, undefined, this.context);
    if (parent.items.length === 0) throw new Error("Conversation has no entries to fork");
    const child = await conv.fork(
      atEntryId as EntryId,
      {
        ownership: { kind: "ownerless" },
        agent: {
          model: { provider: this.setup.providerId, modelId: this.setup.modelId },
          thinkingLevel: this.setup.thinkingLevel,
        },
      },
      this.context,
    );
    const now = Date.now();
    const meta: ChatMeta = {
      id: String(child.id),
      title: title?.trim() || `Fork of ${rawId}`,
      createdAt: now,
      updatedAt: now,
      archived: false,
    };
    await this.harness.commit(async (tx) => {
      const doc = await tx.doc(ChatsDoc);
      if (!doc.items.some((item) => item.id === meta.id)) doc.items.push(meta);
    }, this.context);
    const summary = await this.summary(meta);
    if (!summary) throw new Error("Created fork is missing");
    this.events.log("chat.forked", { parent: rawId, child: String(child.id), at: atEntryId });
    return summary;
  }

  // ---- skill forge -------------------------------------------------------

  async skillDrafts(): Promise<SkillDraft[]> {
    return this.forge.list();
  }

  async approveSkillDraft(id: string): Promise<SkillDraft> {
    const draft = await this.forge.approve(id);
    this.events.log("skill.draft.approved", { id, skillId: draft.approvedSkillId });
    return draft;
  }

  async discardSkillDraft(id: string): Promise<SkillDraft> {
    const draft = await this.forge.discard(id);
    this.events.log("skill.draft.discarded", { id });
    return draft;
  }

  /**
   * Distil a conversation into a draft skill. Read-only with respect to the
   * live registry: the draft waits in `data/skills-drafts` until approved.
   */
  async forgeSkillFromChat(rawId: string, options: { title?: string; rationale?: string } = {}): Promise<SkillDraft> {
    const conv = await this.conversation(rawId);
    const page = await conv.entries({ order: "ascending" }, 400, undefined, this.context);
    const userMessages: string[] = [];
    const toolNames: string[] = [];
    const entryIds: number[] = [];
    for (const entry of page.items) {
      if (entry.kind === "pi.user") {
        const message = entry.model?.[0];
        const text = message ? textOfContent(message.content) : "";
        if (text.trim().length > 0) {
          userMessages.push(text.trim());
          entryIds.push(entry.id);
        }
      } else if (entry.kind === "pi.assistant") {
        for (const message of entry.model ?? []) {
          for (const block of Array.isArray(message.content) ? message.content : []) {
            if (block && typeof block === "object" && "name" in block && typeof block.name === "string") {
              toolNames.push(block.name);
            }
          }
        }
      }
    }
    if (userMessages.length === 0) throw new Error("Conversation has no user messages to learn from");
    const chats = await this.harness.snapshot(ChatsDoc, this.context);
    const meta = chats?.items.find((item) => item.id === rawId);
    const id = randomUUID();
    const input = draftFromTranscript(
      {
        title: options.title?.trim() || meta?.title || "untitled-procedure",
        userMessages,
        toolNames,
        conversationId: rawId,
        entryIds,
        ...(options.rationale !== undefined ? { rationale: options.rationale } : {}),
      },
      { id, now: Date.now() },
    );
    const draft = await this.forge.create(input);
    this.events.log("skill.draft.forged", { id: draft.id, conversationId: rawId });
    return draft;
  }

  async close(): Promise<void> {
    this.events.log("host.stopping");
    await this.channels.stop().catch((error: unknown) => console.warn("[nova] channel shutdown failed", error));
    await this.mcp.close().catch((error: unknown) => console.warn("[nova] MCP shutdown failed", error));
    await this.sandbox.dispose().catch(() => undefined);
    await this.executionRouter.disposeAll().catch(() => undefined);
    await this.codemodeSandbox.close().catch((error: unknown) => console.warn("[nova] codemode shutdown failed", error));
    this.memorySearch.index?.close();
    this.memoryHistory.close();
    await this.harness.close(this.context);
  }

  /**
   * Whether this shard is in the middle of something a restart would cut short.
   *
   * A model change has to reopen the shard, but killing a running turn to pick
   * up a new model is worse than letting it finish on the old one. Sleeping
   * timers and pending reservations are persisted, so they do not count.
   */
  async hasLiveWork(): Promise<boolean> {
    try {
      const inspection = await this.harness.inspect(this.context);
      if (inspection.submissions.length > 0) return true;
      return inspection.tasks.some((task) => {
        const kind = task.state.kind;
        return kind === "running" || kind === "waiting" || kind === "completing";
      });
    } catch {
      // If we cannot tell, assume it is busy and leave it alone.
      return true;
    }
  }

  /** The profile as stored, for the settings drawer. */
  async personaProfile(): Promise<PersonaProfile | undefined> {
    return loadPersona(this.config.dataDir);
  }

  /**
   * Saves the profile and applies it to the next run.
   *
   * The persona section reads `this.persona` on every render, so replacing its
   * fields in place is enough: no shard reopen, no interrupted turn.
   */
  async updatePersona(body: Record<string, unknown>): Promise<PersonaProfile> {
    const saved = await savePersona(this.config.dataDir, body);
    const resolved = resolvePersona(this.config, saved);
    this.persona.displayName = resolved.displayName;
    this.persona.instructions = resolved.instructions;
    this.events.log("persona.updated", { displayName: resolved.displayName ?? null });
    return saved;
  }
}
