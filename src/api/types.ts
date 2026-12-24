/**
 * The wire contract between the server and every client.
 *
 * These types are the source of truth for what `/api/*` returns and what the
 * two SSE streams carry. They exist so a future React client (P3) can import
 * them instead of re-deriving field names from the handlers, and so a breaking
 * change is a compile error on both sides rather than a runtime `undefined`.
 *
 * Nothing here holds logic: a type that needs behaviour belongs in the module
 * that owns the state, and this file re-exports it.
 */
import type { ApprovalItem, BotGroupItem, BotItem, ChannelLinkItem, MemoryFact, NotificationItem, ReminderItem, RoutineItem } from "../docs.ts";
import type { InboxItem } from "../inbox/service.ts";
import type { HandoffItem } from "../docs.ts";
import type { GoalItem } from "../goals/types.ts";
import type { MemoryItem, MemoryKind, MemoryScope } from "../memory/types.ts";
import type { UsageEntry, UsageSource, UsageSummary } from "../usage/ledger.ts";
import type { FeedbackItem, FeedbackValue } from "../feedback/types.ts";
import type { SkillDraft } from "../skills/forge.ts";
import type { SkillManifest } from "../skills/registry.ts";
import type { PolicyConfig, PermissionMode } from "../policy/engine.ts";
import type { SandboxStatus } from "../sandbox/types.ts";
import type { PersonaRef } from "../persona/store.ts";

export type { ApprovalItem, BotGroupItem, BotItem, ChannelLinkItem, MemoryFact, MemoryItem, MemoryKind, MemoryScope, NotificationItem, ReminderItem, RoutineItem, GoalItem, UsageEntry, UsageSource, UsageSummary, SkillDraft, SkillManifest, PolicyConfig, SandboxStatus, FeedbackItem, FeedbackValue };

/** A conversation as the rail and the transcript header render it. */
export type ConversationSummary = {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  archived: boolean;
  /** A bot's private session: openable as evidence, never a rail row. */
  internal?: boolean;
  bot?: { id: string; name: string; color: string; avatarEmoji?: string; avatarShape?: string };
  group?: {
    id: string;
    name: string;
    memberCount: number;
    members?: Array<{ id: string; name: string; color: string; avatarEmoji?: string; avatarShape?: string }>;
  };
  agent: { provider: string; modelId: string; modelName: string; thinkingLevel: string };
};

export type MessagePage = {
  conversation: ConversationSummary;
  entries: unknown[];
  hasMore: boolean;
};

export type AskResult = {
  status: "done" | "unanswered";
  answer?: string;
  reason?: string;
  detail?: string;
  conversationId: string;
};

/** The account-scoped health block inside `bootstrap`. */
export type HealthView = {
  ok: true;
  provider: string;
  model: string;
  modelName: string;
  thinkingLevel: string;
  storage: string;
  workspace: string;
  source: string;
  sandbox: {
    mode: SandboxStatus["mode"];
    available: boolean;
    isolated: boolean;
    label: string;
    detail: string;
  };
};

/** Everything the client needs before it opens a stream. */
export type BootstrapView = {
  health: HealthView;
  conversations: ConversationSummary[];
  bots: BotItem[];
  groups: BotGroupItem[];
  models: unknown;
  memory: {
    items: MemoryItem[];
    facts: MemoryFact[];
    stats: unknown;
    vectors: unknown;
    /** Proposals awaiting the owner's decision, newest first. */
    pending: Array<{ id: string; text: string; kind: MemoryKind; scope: string; createdAt: number }>;
  };
  reminders: { items: ReminderItem[] };
  routines: { items: RoutineItem[] };
  approvals: { items: ApprovalItem[]; sessionAllowlist?: string[] };
  handoffs: HandoffItem[];
  feedback: FeedbackItem[];
  inbox: {
    items: InboxItem[];
    count: number;
    brief: {
      at: number;
      reminders: Array<{ id: string; text: string; dueAt: number }>;
      goals: Array<{ id: string; title: string; progress: unknown; status: string }>;
      routines: Array<{ id: string; title: string; lastRunAt: number; lastStatus: string }>;
      waiting: { approvals: number; memories: number };
    };
  };
  notifications: { items: NotificationItem[] };
  usage: { session: unknown; ledger: UsageSummary };
  channels: unknown;
  channelLinks: ChannelLinkItem[];
  skills: SkillManifest[];
  skillDrafts: SkillDraft[];
  goals: { items: GoalItem[] };
  mcp: unknown;
  policy: PolicyConfig;
  /** The composer's current execution mode for this account session. */
  permissionMode: PermissionMode;
  memoryVectors: unknown;
};

/** The heartbeat's config and what it would decide right now. */
export type HeartbeatView = {
  enabled: boolean;
  intervalMs: number;
  quietHours: { start: number; end: number };
  dailyBudgetUsd: number;
  spentTodayUsd: number;
  lastHeartbeatAt: number;
  decision: { fire: boolean; reason: string };
};

export type PersonaView = {
  persona: PersonaRef;
  defaults: { displayName: string; instructions: string | null };
};

// ------------------------------------------------------------------ SSE

/** One frame of `/api/conversations/:id/stream`. */
export type ViewEvent = {
  mode: "full" | "append" | "docs";
  entries: unknown[];
  conversation: ConversationSummary;
  docs: Record<string, unknown>;
  before?: number;
};

/** One frame of `/api/events`: a whole session document after a commit. */
export type DocEvent = {
  kind: string;
  value: unknown;
};

export type StreamErrorEvent = { message: string };

/**
 * Every event name the two streams emit.
 *
 * A client that switches on `event` should cover this union; a new name added
 * here is a compile error in the client's exhaustive switch, which is the point.
 */
export type SseEventName = "view" | "doc" | "end" | "error";

// ------------------------------------------------------------------ errors

/**
 * The JSON error body every failing route returns.
 *
 * `code` is present only where the client branches on it (today:
 * `model_not_configured`, which opens the setup card instead of an error toast).
 */
export type ApiErrorBody = {
  error: string;
  code?: "model_not_configured";
};