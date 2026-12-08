import { randomUUID } from "node:crypto";
import { join } from "node:path";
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
import type { NovaConfig } from "./config.ts";
import {
  ChatsDoc,
  ChannelLinksDoc,
  BotsDoc,
  BotBindingsDoc,
  BotGroupsDoc,
  BotGroupBindingsDoc,
  MemoryDoc,
  NotificationsDoc,
  RemindersDoc,
  RoutinesDoc,
  ApprovalsDoc,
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
import { ReminderExtension, ReminderTask, type ReminderInput } from "./extensions/reminders.ts";
import { createFilesExtension } from "./extensions/files.ts";
import { ApprovalDecision } from "./extensions/approval.ts";
import { createMemoryExtension } from "./extensions/memory.ts";
import { createPersonaExtension } from "./extensions/persona.ts";
import { loadPersona, resolvePersona, savePersona, type PersonaProfile, type PersonaRef } from "./persona/store.ts";
import { createWebExtension } from "./extensions/web.ts";
import { RoutineExtension, RoutineTask, nextRunAt, validateSchedule, type RoutineInput } from "./extensions/routines.ts";
import { assertModel, createAgentModelSetup, type AgentModelSetup } from "./models.ts";
import { SkillRegistry } from "./skills/registry.ts";
import { createSkillsExtension } from "./extensions/skills.ts";
import { McpManager } from "./mcp/manager.ts";
import { createMcpExtension } from "./extensions/mcp.ts";
import { PolicyEngine } from "./policy/engine.ts";
import { createGuardExtension } from "./extensions/guard.ts";
import { SandboxManager } from "./sandbox/manager.ts";
import { createSandboxExtension } from "./extensions/sandbox.ts";
import { EventLog } from "./observability/event-log.ts";
import { ChannelManager } from "./channels/manager.ts";
import type { ChannelId } from "./channels/types.ts";
import { GoalsExtension } from "./extensions/goals.ts";
import { GoalEntry, GoalsDoc, type GoalsState } from "./docs.ts";
import type { GoalItem, GoalStatus } from "./goals/types.ts";
import { GOAL_STATUSES, MAX_GOALS, MAX_EVIDENCE, MAX_CRITERIA } from "./goals/types.ts";
import { GoalError, addEvidence, budgetState, cloneGoal, createGoal, describeGoal, progressOf, setStatus, toggleCriterion } from "./goals/service.ts";
import { buildTimeline, type Timeline } from "./flight/recorder.ts";
import { SkillForge, draftFromTranscript, type SkillDraft } from "./skills/forge.ts";
import { applyBotInput, defaultBot, MAX_BOTS, newBot, readBotInput } from "./bots/store.ts";
import { applyGroupInput, newGroup, readGroupInput, routeMention, MAX_GROUPS } from "./bots/group-store.ts";
import {
  applySupersede,
  clampConfidence,
  memoryStats,
  legacyFactToMemory,
  memoryToLegacyFact,
} from "./memory/service.ts";
import { createMemorySearch, type MemorySearch, type MemorySearchStatus } from "./memory/search.ts";
import type { MemoryItem, MemoryKind, MemoryQuery, MemoryScope } from "./memory/types.ts";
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
  bot?: {
    id: string;
    name: string;
    color: string;
    avatarEmoji?: string;
  };
  group?: {
    id: string;
    name: string;
    memberCount: number;
  };
  agent: {
    provider: string;
    modelId: string;
    modelName: string;
    thinkingLevel: string;
  };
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
  readonly events: EventLog;
  readonly channels: ChannelManager;
  readonly forge: SkillForge;
  readonly memorySearch: MemorySearch;
  /** Live profile the persona extension reads; replaced in place on save. */
  readonly persona: PersonaRef;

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
      events: EventLog;
      channels: ChannelManager;
      forge: SkillForge;
      memorySearch: MemorySearch;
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
    this.events = services.events;
    this.channels = services.channels;
    this.forge = services.forge;
    this.memorySearch = services.memorySearch;
  }

  static async open(config: NovaConfig): Promise<AgentHost> {
    const setup = createAgentModelSetup(config);
    const storagePath = join(config.dataDir, "nova.sqlite");
    const storage = await openNodeSqliteStorage(storagePath);
    const context = BACKGROUND_CONTEXT;

    const skills = new SkillRegistry(join(config.dataDir, "skills"));
    await skills.ensureRoot();
    const forge = new SkillForge(join(config.dataDir, "skills-drafts"), skills);
    await forge.ensureRoot();
    const mcp = new McpManager(join(config.dataDir, "mcp", "servers.json"));
    await mcp.load();
    const policy = new PolicyEngine(join(config.dataDir, "policy.json"));
    await policy.load();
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
    const events = new EventLog({ dir: join(config.dataDir, "logs") });
    const memorySearch = createMemorySearch({
      mode: config.memoryVectors,
      indexPath: join(config.dataDir, "memory-vectors.sqlite"),
      embeddingBaseUrl: config.embeddingBaseUrl,
      embeddingApiKey: config.embeddingApiKey,
      embeddingModel: config.embeddingModel,
      embeddingDim: config.embeddingDim,
    });

    const registry = createRegistry();
    const personaProfile = await loadPersona(config.dataDir);
    const persona = resolvePersona(config, personaProfile);
    registry.install(createPersonaExtension(persona));
    registry.install(createMemoryExtension(memorySearch));
    registry.install(GoalsExtension);
    registry.install(createSkillsExtension(skills));
    registry.install(createMcpExtension(mcp));
    registry.install(createSandboxExtension(sandbox, { evaluate: (input) => policy.evaluate(input) }));
    registry.install(createGuardExtension(policy));
    registry.install(ReminderExtension);
    registry.install(createFilesExtension(config.workspaceDir));
    registry.install(createWebExtension(config.allowPrivateFetch));
    registry.install(RoutineExtension);

    let hostRef: AgentHost | undefined;
    const harness = await Harness.open(
      storage,
      {
        models: setup.models,
        registry,
        settings: {
          retry: { maxRetries: 2 },
          compaction: { enabled: true },
          toolExecution: "parallel",
          steeringMode: "all",
          followUpMode: "all",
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
      events,
      channels,
      forge,
      memorySearch,
    });
    hostRef = host;
    await host.ensureDocs();
    await host.migrateMemory();
    await host.reconcileChats();
    harness.resume();
    if (config.channelAutoStart) {
      await channels.start().catch((error) => {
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
    }, this.context);
  }

  private async migrateMemory(): Promise<void> {
    await this.harness.commit(async (tx) => {
      const state = await tx.doc(MemoryDoc);
      const items = (state.items ??= []);
      if (state.facts.length === 0) return;
      const now = Date.now();
      for (const fact of state.facts) {
        if (items.some((item) => item.id === fact.id)) continue;
        items.push(legacyFactToMemory(fact));
      }
      state.facts = [];
      state.migratedAt = now;
      for (const item of items) {
        if (!Number.isFinite(item.confidence)) item.confidence = 1;
        if (!Number.isFinite(item.revision)) item.revision = 1;
        if (!Number.isFinite(item.useCount)) item.useCount = 0;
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

  async listChats(includeArchived = false): Promise<ConversationSummary[]> {
    const chats = await this.harness.snapshot(ChatsDoc, this.context);
    const items = [...(chats?.items ?? [])]
      .filter((item) => includeArchived || !item.archived)
      .sort((a, b) => b.updatedAt - a.updatedAt);
    const result: ConversationSummary[] = [];
    for (const item of items) {
      const summary = await this.summary(item);
      if (summary) result.push(summary);
    }
    return result;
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
    return {
      id: String(id),
      title: meta.title,
      createdAt: meta.createdAt,
      updatedAt: meta.updatedAt,
      archived: meta.archived,
      ...(binding
        ? {
            bot: {
              id: binding.id,
              name: binding.name,
              color: binding.color,
              ...(binding.avatarEmoji ? { avatarEmoji: binding.avatarEmoji } : {}),
            },
          }
        : {}),
      ...(group
        ? {
            group: {
              id: group.id,
              name: group.name,
              memberCount: group.botIds.length,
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
    const needle = query.trim();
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
   * Write a text file the user typed in the browser. This is the user acting
   * directly, so it does not park on the approval gate the agent's `write_file`
   * tool uses; the containment check is the same.
   */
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

  async submit(rawId: string, content: string, requestId?: string): Promise<{ submissionId: string; conversationId: string }> {
    const conv = await this.conversation(rawId);
    const text = await this.routeGroupMessage(rawId, content.trim());
    if (text.length === 0) throw new Error("Message is empty");
    const submission = await conv.submit(
      { type: "input", content: text, requestId: requestId ?? randomUUID() },
      this.context,
    );
    await this.updateMeta(rawId, (meta) => {
      if (meta.title === "New chat" || meta.title === "Home") meta.title = titleFrom(text);
      meta.updatedAt = Date.now();
    });
    return { submissionId: String(submission.id), conversationId: String(conv.id) };
  }

  async ask(rawId: string, content: string, requestId?: string, timeoutMs = 180_000): Promise<AskResult> {
    const conv = await this.conversation(rawId);
    const text = await this.routeGroupMessage(rawId, content.trim());
    if (text.length === 0) throw new Error("Message is empty");
    const submission = await conv.submit(
      { type: "input", content: text, requestId: requestId ?? randomUUID() },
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
    const conv = await this.conversation(rawId);
    await conv.abort(this.context);
  }

  async compact(rawId: string, instructions?: string): Promise<string> {
    const conv = await this.conversation(rawId);
    const id = await conv.compact(instructions, this.context);
    return String(id);
  }

  async configure(rawId: string, change: { modelId?: string; provider?: string; thinkingLevel?: string }): Promise<void> {
    const conv = await this.conversation(rawId);
    const agent = await conv.agent(this.context);
    const provider = change.provider ?? agent.model?.provider ?? this.setup.providerId;
    const modelId = change.modelId ?? agent.model?.modelId ?? this.setup.modelId;
    assertModel(this.setup, provider, modelId);
    const thinking = change.thinkingLevel as never | undefined;
    await conv.configure(
      {
        model: { provider, modelId },
        ...(thinking !== undefined ? { thinkingLevel: thinking } : {}),
      },
      this.context,
    );
    await this.updateMeta(rawId, (meta) => {
      meta.updatedAt = Date.now();
    });
  }

  async memory(query: MemoryQuery = {}): Promise<{
    items: MemoryItem[];
    facts: MemoryFact[];
    stats: ReturnType<typeof memoryStats>;
    vectors: MemorySearchStatus;
  }> {
    const state = await this.harness.snapshot(MemoryDoc, this.context);
    const items = state?.items ?? [];
    await this.memorySearch.prepare(items);
    const selected = query.query?.trim()
      ? (await this.memorySearch.search(items, query.query, { ...query, limit: query.limit ?? 100 })).items
      : [...items]
          .filter((item) => {
            if (query.kind !== undefined && item.kind !== query.kind) return false;
            if (query.scope !== undefined && item.scope !== query.scope) return false;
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
          .slice(0, Math.min(500, query.limit ?? 500));
    return {
      items: selected,
      facts: selected.map(memoryToLegacyFact),
      stats: memoryStats(items),
      vectors: this.memorySearch.status,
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
      supersedes?: string[];
    } = {},
  ): Promise<MemoryItem> {
    const clean = text.trim();
    if (clean.length === 0) throw new Error("Memory text is empty");
    const now = Date.now();
    const kind = options.kind ?? "fact";
    const scope = options.scope ?? "global";
    const item: MemoryItem = {
      id: randomUUID(),
      text: clean,
      kind,
      scope,
      tags: [...new Set(tags.map((tag) => tag.trim()).filter(Boolean))],
      source: "user",
      confidence: confidenceFraction(options.confidence),
      createdAt: now,
      updatedAt: now,
      useCount: 0,
      revision: 1,
      ...(scope === "conversation" && options.conversationId ? { conversationId: options.conversationId } : {}),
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
        item.id = duplicate.id;
      } else {
        items.push(item);
      }
      if (options.supersedes !== undefined && options.supersedes.length > 0) {
        applySupersede(items, item.id, options.supersedes, now);
      }
    }, this.context);
    this.events.log("memory.added", { id: item.id, kind, scope });
    this.memorySearch.markDirty();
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
    await this.harness.commit(async (tx) => {
      const state = await tx.doc(MemoryDoc);
      const item = (state.items ?? []).find((candidate) => candidate.id === id);
      if (!item) return;
      if (change.text !== undefined) {
        const clean = change.text.trim();
        if (clean.length === 0) throw new Error("Memory text is empty");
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
    return updated;
  }

  async deleteMemory(id: string): Promise<boolean> {
    let removed = false;
    await this.harness.commit(async (tx) => {
      const state = await tx.doc(MemoryDoc);
      const items = state.items ?? [];
      const index = items.findIndex((item) => item.id === id);
      if (index >= 0) {
        items.splice(index, 1);
        removed = true;
      }
    }, this.context);
    if (removed) this.events.log("memory.deleted", { id });
    if (removed) this.memorySearch.markDirty();
    return removed;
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
      }
    }, this.context);
    result.imported = added.length;
    result.items = added;
    if (added.length > 0) {
      this.events.log("memory.imported", { count: added.length, skipped: result.skipped });
      this.memorySearch.markDirty();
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

  async approvals(): Promise<{ items: ApprovalItem[] }> {
    const state = await this.harness.snapshot(ApprovalsDoc, this.context);
    const order = { pending: 0, allowed: 1, denied: 2, expired: 3 };
    return {
      items: [...(state?.items ?? [])].sort(
        (a, b) => order[a.status] - order[b.status] || b.createdAt - a.createdAt,
      ),
    };
  }

  async decideApproval(id: string, allow: boolean): Promise<{ status: string }> {
    const state = await this.harness.snapshot(ApprovalsDoc, this.context);
    const item = state?.items.find((candidate) => candidate.id === id);
    if (!item) throw new NotFoundError("Unknown approval");
    if (item.status !== "pending") throw new Error(`Approval is already ${item.status}`);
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
    return { status };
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

  async usage(): Promise<unknown> {
    return this.harness.usage(this.context);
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

  // ---- bots --------------------------------------------------------------

  /**
   * Every assistant this account can talk to.
   *
   * The implicit default bot is always first and is synthesised from the
   * account persona, so an install that never created a bot still shows one in
   * the picker instead of an empty list.
   */
  async bots(): Promise<BotItem[]> {
    const state = await this.harness.snapshot(BotsDoc, this.context);
    const items = [...(state?.items ?? [])].sort((a, b) => a.createdAt - b.createdAt);
    return [defaultBot(this.persona.instructions), ...items];
  }

  private async requireBot(id: string): Promise<BotItem | undefined> {
    const state = await this.harness.snapshot(BotsDoc, this.context);
    return state?.items.find((item) => item.id === id);
  }

  async createBot(body: Record<string, unknown>): Promise<BotItem> {
    const input = readBotInput(body);
    if (input.provider && input.modelId) assertModel(this.setup, input.provider, input.modelId);
    let created: BotItem | undefined;
    await this.harness.commit(async (tx) => {
      const doc = await tx.doc(BotsDoc);
      if (doc.items.length >= MAX_BOTS) throw new HttpError(400, `At most ${MAX_BOTS} bots are allowed`);
      const bot = newBot(input);
      doc.items.push(bot);
      created = { ...bot };
    }, this.context);
    if (!created) throw new Error("Bot was not created");
    this.events.log("bot.created", { botId: created.id, name: created.name });
    return created;
  }

  async updateBot(rawId: string, body: Record<string, unknown>): Promise<BotItem> {
    const input = readBotInput(body);
    if (input.provider && input.modelId) assertModel(this.setup, input.provider, input.modelId);
    let updated: BotItem | undefined;
    await this.harness.commit(async (tx) => {
      const doc = await tx.doc(BotsDoc);
      const bot = doc.items.find((item) => item.id === rawId);
      if (!bot) throw new NotFoundError("Unknown bot");
      applyBotInput(bot, input);
      updated = { ...bot };
    }, this.context);
    if (!updated) throw new Error("Bot was not updated");
    this.events.log("bot.updated", { botId: rawId });
    return updated;
  }

  /**
   * Deletes a bot and unbinds every conversation that pointed at it.
   *
   * Unbinding matters: a stale binding would silently fall back to the default
   * persona, which looks like "my bot turned into nova" rather than an error.
   * Group rosters are repaired in the same commit: a deleted member is dropped,
   * a group left with no members is deleted along with its bindings, and a
   * group whose default speaker disappeared falls back to its first member.
   */
  async deleteBot(rawId: string): Promise<void> {
    await this.harness.commit(async (tx) => {
      const doc = await tx.doc(BotsDoc);
      const index = doc.items.findIndex((item) => item.id === rawId);
      if (index < 0) throw new NotFoundError("Unknown bot");
      doc.items.splice(index, 1);
      const bindings = await tx.doc(BotBindingsDoc);
      bindings.items = bindings.items.filter((item) => item.botId !== rawId);

      const groups = await tx.doc(BotGroupsDoc);
      const emptied = new Set<string>();
      groups.items = groups.items.filter((group) => {
        if (!group.botIds.includes(rawId)) return true;
        group.botIds = group.botIds.filter((id) => id !== rawId);
        if (group.botIds.length === 0) {
          emptied.add(group.id);
          return false;
        }
        if (group.defaultBotId === rawId) group.defaultBotId = group.botIds[0];
        return true;
      });
      if (emptied.size > 0) {
        const groupBindings = await tx.doc(BotGroupBindingsDoc);
        groupBindings.items = groupBindings.items.filter((item) => !emptied.has(item.groupId));
      }
    }, this.context);
    this.events.log("bot.deleted", { botId: rawId });
  }

  /** The bot bound to a conversation, or `undefined` when it uses the persona. */
  async conversationBot(rawId: string): Promise<BotItem | undefined> {
    const state = await this.harness.snapshot(BotBindingsDoc, this.context);
    const binding = state?.items.find((item) => item.conversationId === String(rawId));
    if (!binding) return undefined;
    return this.requireBot(binding.botId);
  }

  /**
   * Binds a conversation to a bot, or clears the binding.
   *
   * A bot with its own model also reconfigures the conversation, so picking a
   * "fast" specialist actually runs on the model it advertises.
   */
  async bindConversationBot(rawId: string, botId: string | undefined): Promise<void> {
    const conv = await this.conversation(rawId);
    void conv;
    // The default assistant is synthesised from the persona rather than
    // stored, so selecting it means "clear the binding".
    if (botId === "default") botId = undefined;
    let bot: BotItem | undefined;
    if (botId) {
      bot = await this.requireBot(botId);
      if (!bot) throw new NotFoundError("Unknown bot");
    }
    await this.harness.commit(async (tx) => {
      const groups = await tx.doc(BotGroupBindingsDoc);
      groups.items = groups.items.filter((item) => item.conversationId !== String(rawId));
      const doc = await tx.doc(BotBindingsDoc);
      doc.items = doc.items.filter((item) => item.conversationId !== String(rawId));
      if (bot) doc.items.push({ conversationId: String(rawId), botId: bot.id, updatedAt: Date.now() });
    }, this.context);
    if (bot?.provider && bot.modelId) {
      await this.configure(rawId, { provider: bot.provider, modelId: bot.modelId });
    }
    this.events.log("bot.bound", { conversationId: String(rawId), botId: bot?.id ?? null });
  }

  /** Clears a bot binding without touching the group binding. */
  private async setSpeaker(rawId: string, botId: string): Promise<void> {
    let bot: BotItem | undefined;
    if (botId !== "default") {
      bot = await this.requireBot(botId);
      if (!bot) throw new NotFoundError("Unknown bot");
    }
    await this.harness.commit(async (tx) => {
      const doc = await tx.doc(BotBindingsDoc);
      doc.items = doc.items.filter((item) => item.conversationId !== String(rawId));
      if (bot) doc.items.push({ conversationId: String(rawId), botId: bot.id, updatedAt: Date.now() });
    }, this.context);
    if (bot?.provider && bot.modelId) await this.configure(rawId, { provider: bot.provider, modelId: bot.modelId });
  }

  // ---- groups -------------------------------------------------------------

  async groups(): Promise<BotGroupItem[]> {
    const state = await this.harness.snapshot(BotGroupsDoc, this.context);
    return [...(state?.items ?? [])].sort((a, b) => a.createdAt - b.createdAt);
  }

  private async requireGroup(id: string): Promise<BotGroupItem | undefined> {
    const state = await this.harness.snapshot(BotGroupsDoc, this.context);
    return state?.items.find((item) => item.id === id);
  }

  /** Rejects a roster that names a bot this account does not own. */
  private async validateMembers(botIds: string[]): Promise<void> {
    const state = await this.harness.snapshot(BotsDoc, this.context);
    const owned = new Set((state?.items ?? []).map((item) => item.id));
    for (const id of botIds) {
      if (!owned.has(id)) throw new HttpError(400, "a group may only contain this account's bots");
    }
  }

  async createGroup(body: Record<string, unknown>): Promise<BotGroupItem> {
    const input = readGroupInput(body);
    await this.validateMembers(input.botIds);
    let created: BotGroupItem | undefined;
    await this.harness.commit(async (tx) => {
      const doc = await tx.doc(BotGroupsDoc);
      if (doc.items.length >= MAX_GROUPS) throw new HttpError(400, `At most ${MAX_GROUPS} groups are allowed`);
      const group = newGroup(input);
      doc.items.push(group);
      created = { ...group, botIds: [...group.botIds] };
    }, this.context);
    if (!created) throw new Error("Group was not created");
    this.events.log("group.created", { groupId: created.id, name: created.name });
    return created;
  }

  async updateGroup(rawId: string, body: Record<string, unknown>): Promise<BotGroupItem> {
    const input = readGroupInput(body);
    await this.validateMembers(input.botIds);
    let updated: BotGroupItem | undefined;
    await this.harness.commit(async (tx) => {
      const doc = await tx.doc(BotGroupsDoc);
      const group = doc.items.find((item) => item.id === rawId);
      if (!group) throw new NotFoundError("Unknown group");
      applyGroupInput(group, input);
      updated = { ...group, botIds: [...group.botIds] };
    }, this.context);
    if (!updated) throw new Error("Group was not updated");
    this.events.log("group.updated", { groupId: rawId });
    return updated;
  }

  /** Deleting a group unbinds every conversation that used it, like a bot. */
  async deleteGroup(rawId: string): Promise<void> {
    await this.harness.commit(async (tx) => {
      const doc = await tx.doc(BotGroupsDoc);
      const index = doc.items.findIndex((item) => item.id === rawId);
      if (index < 0) throw new NotFoundError("Unknown group");
      doc.items.splice(index, 1);
      const bindings = await tx.doc(BotGroupBindingsDoc);
      bindings.items = bindings.items.filter((item) => item.groupId !== rawId);
    }, this.context);
    this.events.log("group.deleted", { groupId: rawId });
  }

  async conversationGroup(rawId: string): Promise<BotGroupItem | undefined> {
    const state = await this.harness.snapshot(BotGroupBindingsDoc, this.context);
    const binding = state?.items.find((item) => item.conversationId === String(rawId));
    if (!binding) return undefined;
    return this.requireGroup(binding.groupId);
  }

  /**
   * Resolves a channel's stored `agentId` ("bot:<id>" or "group:<id>").
   *
   * Returns `undefined` for a stale id rather than throwing: the channel keeps
   * receiving, it just falls back to the default assistant, which is a better
   * failure mode than a bot that silently stops answering.
   */
  async resolveChannelAgent(agentId: string): Promise<{ kind: "bot" | "group"; id: string; name: string } | undefined> {
    const separator = agentId.indexOf(":");
    const kind = agentId.slice(0, separator);
    const id = agentId.slice(separator + 1);
    if (separator <= 0 || id.length === 0) return undefined;
    if (kind === "bot") {
      const bot = await this.requireBot(id);
      return bot ? { kind: "bot", id: bot.id, name: bot.name } : undefined;
    }
    if (kind === "group") {
      const group = await this.requireGroup(id);
      return group ? { kind: "group", id: group.id, name: group.name } : undefined;
    }
    return undefined;
  }

  /** Applies a resolved channel agent to that channel's own conversation. */
  async applyChannelAgent(
    conversationId: string,
    agent: { kind: "bot" | "group"; id: string },
  ): Promise<void> {
    if (agent.kind === "group") await this.bindConversationGroup(conversationId, agent.id);
    else await this.bindConversationBot(conversationId, agent.id);
  }

  /**
   * Binds a conversation to a group and makes its current speaker the default.
   *
   * A group and a single bot are mutually exclusive bindings: the group owns
   * the roster, and the bot binding becomes the *active speaker*. Writing both
   * in one commit keeps a half-bound conversation from existing.
   */
  async bindConversationGroup(rawId: string, groupId: string | undefined): Promise<void> {
    await this.conversation(rawId);
    let group: BotGroupItem | undefined;
    if (groupId) {
      group = await this.requireGroup(groupId);
      if (!group) throw new NotFoundError("Unknown group");
    }
    await this.harness.commit(async (tx) => {
      const groups = await tx.doc(BotGroupBindingsDoc);
      groups.items = groups.items.filter((item) => item.conversationId !== String(rawId));
      if (group) groups.items.push({ conversationId: String(rawId), groupId: group.id, updatedAt: Date.now() });
      if (!group) return;
      const bots = await tx.doc(BotBindingsDoc);
      bots.items = bots.items.filter((item) => item.conversationId !== String(rawId));
      bots.items.push({ conversationId: String(rawId), botId: group.defaultBotId, updatedAt: Date.now() });
    }, this.context);
    if (group) {
      const bot = await this.requireBot(group.defaultBotId);
      if (bot?.provider && bot.modelId) await this.configure(rawId, { provider: bot.provider, modelId: bot.modelId });
    }
    this.events.log("group.bound", { conversationId: String(rawId), groupId: group?.id ?? null });
  }

  /**
   * Routes a leading `@name` to a member before the turn starts.
   *
   * Returns the text the agent should actually receive. When no mention wins,
   * the default speaker and the original text are kept. The active speaker is
   * persisted, so the next turn in the same group stays with whoever spoke
   * last unless a mention changes it.
   */
  async routeGroupMessage(rawId: string, text: string): Promise<string> {
    const group = await this.conversationGroup(rawId);
    if (!group) return text;
    const state = await this.harness.snapshot(BotsDoc, this.context);
    const members = (state?.items ?? [])
      .filter((item) => group.botIds.includes(item.id))
      .map((item) => ({ id: item.id, name: item.name }));
    const routed = routeMention(text, members);
    if (!routed) return text;
    await this.setSpeaker(rawId, routed.botId);
    return routed.text;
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
    this.memorySearch.index?.close();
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
