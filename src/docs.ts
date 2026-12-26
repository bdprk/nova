import { defineDoc, defineEntry, type JsonObject } from "@earendil-works/pi-durable";
import type { GoalItem } from "./goals/types.ts";
import type { MemoryItem } from "./memory/types.ts";
import type { InboxState } from "./inbox/service.ts";
import type { FeedbackState } from "./feedback/types.ts";

export type MemoryFact = {
  id: string;
  text: string;
  tags: string[];
  createdAt: number;
  updatedAt: number;
};

export type MemoryState = {
  facts: MemoryFact[];
  items?: MemoryItem[];
  migratedAt?: number;
};

export type ChatMeta = {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  archived: boolean;
  /**
   * A conversation that exists for machinery, not for the person's chat list.
   *
   * A bot's private session is one: it holds the bot's own history and is
   * reachable through a handoff, but listing it beside real conversations would
   * turn the rail into a log viewer.
   */
  internal?: boolean;
};

export type ChatsState = {
  items: ChatMeta[];
  /** Set once after the old `medium` default is moved to the configured default. */
  thinkingLevelMigratedAt?: number;
  /** The single-model default every conversation was last synced to (explicit-config installs). */
  modelSyncedTo?: string;
};

export type ReminderStatus = "scheduled" | "fired" | "cancelled";

export type ReminderItem = {
  id: string;
  taskId?: string;
  text: string;
  dueAt: number;
  createdAt: number;
  status: ReminderStatus;
  firedAt?: number;
};

export type RemindersState = {
  items: ReminderItem[];
};

export type NotificationItem = {
  id: string;
  text: string;
  dueAt: number;
  createdAt: number;
  conversationId: string;
  read: boolean;
};

export type NotificationsState = {
  items: NotificationItem[];
};

export type RoutineSchedule =
  | { kind: "daily"; time: string }
  | { kind: "interval"; minutes: number }
  | { kind: "once"; at: number };

export type RoutineStatus = "active" | "cancelled" | "completed";

export type RoutineItem = {
  id: string;
  taskId?: string;
  conversationId: string;
  title: string;
  prompt: string;
  schedule: RoutineSchedule;
  status: RoutineStatus;
  createdAt: number;
  nextRunAt?: number;
  lastRunAt?: number;
  lastStatus?: string;
};

export type ReminderEntryData = {
  id: string;
  text: string;
  dueAt: number;
  createdAt: number;
  firedAt: number;
};

/** Long-term facts and preferences that survive every conversation. */
export const MemoryDoc = defineDoc<MemoryState>({
  kind: "nova.memory",
  version: 1,
  scope: "session",
  initial: () => ({ facts: [] }),
  checkpointWhen: () => false,
});

/** Display metadata for the conversations this host created. */
export const ChatsDoc = defineDoc<ChatsState>({
  kind: "nova.chats",
  version: 1,
  scope: "session",
  initial: () => ({ items: [] }),
  checkpointWhen: () => false,
});

/** Reminders the user scheduled, mirroring durable reminder tasks. */
export const RemindersDoc = defineDoc<RemindersState>({
  kind: "nova.reminders",
  version: 1,
  scope: "session",
  initial: () => ({ items: [] }),
  checkpointWhen: () => false,
});

/** A small inbox of delivered reminders, so every open client can notify. */
export const NotificationsDoc = defineDoc<NotificationsState>({
  kind: "nova.notifications",
  version: 1,
  scope: "session",
  initial: () => ({ items: [] }),
  checkpointWhen: () => false,
});

export type RoutinesState = {
  items: RoutineItem[];
};

export type ApprovalStatus = "pending" | "allowed" | "denied" | "expired";

export type ApprovalItem = {
  id: string;
  actionId?: string;
  taskId: string;
  conversationId: string;
  tool: string;
  summary: string;
  arguments: JsonObject;
  status: ApprovalStatus;
  createdAt: number;
  expiresAt: number;
  decidedAt?: number;
  /**
   * The bot whose delegated task parked this approval.
   *
   * Present only when the request was raised inside a bot session rather than
   * the conversation the owner has open; the approval bar uses it to say
   * "Atlas's delegated task needs you" instead of showing an orphan session.
   */
  viaBotId?: string;
};

export type ApprovalsState = {
  items: ApprovalItem[];
};

export type ChannelLinkItem = {
  channelId: string;
  conversationId: string;
  title: string;
  createdAt: number;
  updatedAt: number;
};

export type ChannelLinksState = {
  items: ChannelLinkItem[];
};

/**
 * A named assistant the user can bind a conversation to.
 *
 * nova ships with one default assistant, but the same account can keep several
 * specialists ("Researcher", "Editor", "Ops") that differ in name, standing
 * instructions, and optionally the model they run on. A conversation binds at
 * most one bot; unbinding falls back to the account-level persona.
 */
export type BotItem = {
  id: string;
  name: string;
  /** Short description shown in the picker. */
  description: string;
  /**
   * Four prompt sections that answer, in order: who the bot is, how it behaves,
   * how it works, and which tools it should prefer. Empty sections are omitted
   * from the prompt.
   */
  identity: string;
  soul: string;
  agents: string;
  tools: string;
  /** `append` keeps nova's built-in rules; `replace` drops them for this bot. */
  promptMode: "append" | "replace";
  /** Avatar: an emoji (legacy) or one of the built-in shape marks. */
  avatarEmoji?: string;
  /**
   * Id of a built-in silhouette the client draws as an SVG face.
   *
   * A closed set, so every bot looks designed rather than "an initial in a
   * coloured circle". Unknown ids fall back to a shape derived from the name;
   * the server never renders it, which keeps the asset out of the wire format.
   */
  avatarShape?: string;
  /** Optional per-bot model override; empty means "use the conversation's". */
  provider?: string;
  modelId?: string;
  /** Accent used for the avatar chip, a CSS colour. */
  color: string;
  /** The account's implicit default assistant cannot be deleted. */
  isDefault?: boolean;
  /**
   * Whether this bot may hand a subtask to another bot.
   *
   * Off by default: delegation is a capability the owner grants deliberately, not
   * something every bot acquires by existing.
   */
  delegate?: boolean;
  /**
   * Extra tools a delegating turn may request beyond the read-only defaults.
   *
   * Empty means read-only regardless of what the model asks for. Naming a tool
   * here is the owner's grant; the receiver's guard still enforces the final
   * list and policy can deny it again.
   */
  delegateTools?: string[];
  createdAt: number;
  updatedAt: number;
};

export type BotsState = {
  items: BotItem[];
};

/** A conversation's binding to a bot, keyed by conversation id. */
export type BotBindingItem = {
  conversationId: string;
  botId: string;
  updatedAt: number;
};

export type BotBindingsState = {
  items: BotBindingItem[];
};

/**
 * A group chat is several bots sharing one conversation.
 *
 * The conversation still has exactly one active speaker at a time (the bot
 * binding), because every prompt, approval and reply belongs to one identity.
 * A group adds the roster and the default speaker; an `@name` in the message
 * selects a different member for that turn.
 */
export type BotGroupItem = {
  id: string;
  name: string;
  description: string;
  botIds: string[];
  defaultBotId: string;
  isDefault?: boolean;
  createdAt: number;
  updatedAt: number;
};

export type BotGroupsState = {
  items: BotGroupItem[];
};

export type BotGroupBindingItem = {
  conversationId: string;
  groupId: string;
  updatedAt: number;
};

export type BotGroupBindingsState = {
  items: BotGroupBindingItem[];
};

/**
 * The conversation each named bot owns.
 *
 * A handoff needs a receiver that already has a model and its own history — an
 * empty conversation created on the fly answers `no_model` (see ADR 001). So a
 * bot gets one durable session, created when the bot is created, and a handoff
 * writes into it like any other turn.
 */
export type BotSessionItem = {
  botId: string;
  /** A bot has one session per group context; absent means the direct chat. */
  groupId?: string;
  conversationId: string;
  updatedAt: number;
};

export type BotSessionsState = {
  items: BotSessionItem[];
};

/**
 * One bot handing a subtask to another.
 *
 * It is a record, not a queue: the work runs as a submit into the receiver's
 * session, and this row is the audit trail of what was asked, by whom, with what
 * grant, and what came back.
 */
export type HandoffStatus = "running" | "done" | "failed" | "cancelled";

export type HandoffItem = {
  id: string;
  /** The conversation the request came from. */
  fromConversationId: string;
  fromBotId: string;
  /** Display identity, so a card never shows a raw UUID. */
  fromBotName?: string;
  toBotId: string;
  toBotName?: string;
  /** The receiver's own session, where the subtask ran. */
  toConversationId: string;
  instruction: string;
  expectedOutput: string;
  /** Tools the caller allowed for this handoff; empty means read-only defaults. */
  grantedTools: string[];
  /** Depth in a chain of handoffs; a direct request is 1. */
  depth: number;
  /** The run that asked, so the ledger spend can be joined back to it. */
  callerRunId?: string;
  /** Which process started the turn; a different one on read means it is stale. */
  bootId?: string;
  status: HandoffStatus;
  resultSummary?: string;
  /** Child answer entry id, for a read-only link into the receiver's session. */
  answerEntryId?: number;
  error?: string;
  /** Wall-clock time the delegated turn took, when it settled. */
  durationMs?: number;
  /** Tokens and cost the receiver spent, when its answer carried usage. */
  totalTokens?: number;
  costUsd?: number;
  createdAt: number;
  finishedAt?: number;
};

export type HandoffsState = {
  items: HandoffItem[];
};

/** Durable routines: prompts the agent runs on a schedule, posting into a conversation. */
export const RoutinesDoc = defineDoc<RoutinesState>({
  kind: "nova.routines",
  version: 1,
  scope: "session",
  initial: () => ({ items: [] }),
  checkpointWhen: () => false,
});

/** Durable approvals for tools that change files the user already has. */
export const ApprovalsDoc = defineDoc<ApprovalsState>({
  kind: "nova.approvals",
  version: 1,
  scope: "session",
  initial: () => ({ items: [] }),
  checkpointWhen: () => false,
});

/** One durable nova conversation per IM channel for single-user mode. */
export const ChannelLinksDoc = defineDoc<ChannelLinksState>({
  kind: "nova.channel-links",
  version: 1,
  scope: "session",
  initial: () => ({ items: [] }),
  checkpointWhen: () => false,
});

/** Named assistants this account can talk to. */
export const BotsDoc = defineDoc<BotsState>({
  kind: "nova.bots",
  version: 1,
  scope: "session",
  initial: () => ({ items: [] }),
  checkpointWhen: () => false,
});

/** Which bot each conversation is bound to. */
export const BotBindingsDoc = defineDoc<BotBindingsState>({
  kind: "nova.bot-bindings",
  version: 1,
  scope: "session",
  initial: () => ({ items: [] }),
  checkpointWhen: () => false,
});

/** Multi-bot groups this account can open a conversation in. */
export const BotGroupsDoc = defineDoc<BotGroupsState>({
  kind: "nova.bot-groups",
  version: 1,
  scope: "session",
  initial: () => ({ items: [] }),
  checkpointWhen: () => false,
});

/** Which group each conversation belongs to. */
export const BotGroupBindingsDoc = defineDoc<BotGroupBindingsState>({
  kind: "nova.bot-group-bindings",
  version: 1,
  scope: "session",
  initial: () => ({ items: [] }),
  checkpointWhen: () => false,
});

/** Which conversation each bot owns. */
export const BotSessionsDoc = defineDoc<BotSessionsState>({
  kind: "nova.bot-sessions",
  version: 1,
  scope: "session",
  initial: () => ({ items: [] }),
  checkpointWhen: () => false,
});

/** Every delegation between bots, for the transcript card and the audit trail. */
export const HandoffsDoc = defineDoc<HandoffsState>({
  kind: "nova.handoffs",
  version: 1,
  scope: "session",
  initial: () => ({ items: [] }),
  checkpointWhen: () => false,
});

/** Transcript entry written when a reminder fires, in the conversation that created it. */
export const ReminderEntry = defineEntry<ReminderEntryData>("app.reminder");

export type RoutineEntryData = {
  id: string;
  title: string;
  prompt: string;
  runAt: number;
};

/** Transcript entry that starts a routine run. */
export const RoutineEntry = defineEntry<RoutineEntryData>("app.routine");

/**
 * Where a run came from, for the parts of the product that are not the chat box.
 *
 * A channel reply, a delegated task and a briefing all spend the same model
 * budget as a typed message; without a marker in the transcript there is no way
 * to say which one a cost belongs to. The entry is bookkeeping: it carries no
 * model content, so it never enters the prompt.
 */
export type AppSourceData = {
  source: "chat" | "channel" | "routine" | "reminder" | "handoff" | "brief";
  /** Channel id, handoff id, routine id, or whatever identifies the caller. */
  ref?: string;
  /** Who started it, when that differs from the account owner. */
  actor?: string;
  /** The calling run of a delegated task, so spend joins back to its turn. */
  callerRunId?: string;
};

export const AppSourceEntry = defineEntry<AppSourceData>("app.source");

/**
 * Who was speaking when a group turn answered.
 *
 * A group conversation keeps one person's turns and several bots' answers in
 * one transcript. Without a marker the browser can only label every answer with
 * the *current* speaker, so history is misattributed the moment the floor
 * changes. The entry carries display identity only; it is bookkeeping.
 */
export type SpeakerEntryData = {
  botId: string;
  name: string;
  color?: string;
  avatarShape?: string;
  avatarEmoji?: string;
};

export const SpeakerEntry = defineEntry<SpeakerEntryData>("app.speaker");

export type HandoffEntryData = {
  id: string;
  from: string;
  to: string;
  status: HandoffStatus;
  summary?: string;
  /** The receiver's session, for a read-only evidence link from the card. */
  toConversationId?: string;
  /** Settle time and the receiver's spend, for the card's meta line. */
  durationMs?: number;
  totalTokens?: number;
  costUsd?: number;
};

/** Transcript marker for one bot handing work to another. */
export const HandoffEntry = defineEntry<HandoffEntryData>("app.handoff");

/**
 * The owner's interaction state for the inbox.
 *
 * The inbox itself is a projection over approvals, proposed memories, reminders
 * and goals; this document stores only the decisions that cannot be derived —
 * what the owner dismissed and what they snoozed — so a rebuild never invents
 * or loses a decision.
 */
export const InboxDoc = defineDoc<InboxState>({
  kind: "nova.inbox",
  version: 1,
  scope: "session",
  initial: (): InboxState => ({ done: {}, snoozed: {} }),
  checkpointWhen: () => false,
});

/**
 * The owner's votes on assistant messages.
 *
 * It lives beside the transcript instead of inside it because a vote is
 * mutable and an entry is immutable. The row keeps the generation task it
 * resolves to, so a later export can attach the vote to the exact run rather
 * than the newest one in the conversation.
 */
export const FeedbackDoc = defineDoc<FeedbackState>({
  kind: "nova.feedback",
  version: 1,
  scope: "session",
  initial: (): FeedbackState => ({ items: [] }),
  checkpointWhen: () => false,
});

export type GoalsState = {
  items: GoalItem[];
};

/**
 * Long-running objectives. A goal is a durable promise: objective, explicit
 * completion criteria, a turn/time budget, and the evidence gathered along the
 * way. It is deliberately smaller than a task graph: the agent works inside a
 * normal conversation and the goal only tracks the contract.
 */
export const GoalsDoc = defineDoc<GoalsState>({
  kind: "nova.goals",
  version: 1,
  scope: "session",
  initial: () => ({ items: [] }),
  checkpointWhen: () => false,
});

export type GoalTurnData = {
  id: string;
  title: string;
  at: number;
  /** Set on the entry written when a goal reaches a new status. */
  status?: string;
  /** Short closing note, when the agent supplied one. */
  note?: string;
};

/** Transcript entry written when a goal starts or is re-entered. */
export const GoalEntry = defineEntry<GoalTurnData>("app.goal");

export type CanvasEntryData = {
  id: string;
  title: string;
  /** Workspace-relative path, so the card opens the same file the drawer lists. */
  path: string;
  at: number;
  description?: string;
};

/**
 * Transcript card for a canvas the agent built.
 *
 * The file under `canvases/` is the canvas; this entry is only the pointer that
 * puts it in the conversation where it was made. If the file is later moved or
 * deleted, the card still says what was made and where it used to live.
 */
export const CanvasEntry = defineEntry<CanvasEntryData>("app.canvas");
