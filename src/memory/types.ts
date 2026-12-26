export type MemoryKind = "fact" | "preference" | "person" | "project" | "decision" | "procedure" | "event";

/** How keyword and vector candidates are combined. */
export type MemoryRankingMode = "tiered" | "rrf";

/**
 * Who can recall a memory.
 *
 * `account` is the old `global`: every bot in this account can read it. The
 * other three narrow it, and they exist because one account now has several
 * bots and several groups, so "shared across every conversation" was no longer
 * the only sensible answer.
 *
 * `global` stays readable so an existing store keeps working; the migration
 * rewrites it to `account` on open.
 */
export type MemoryScope = "account" | "group" | "bot" | "conversation";

/** The scopes a caller may write. `global` is accepted only for legacy input. */
export type MemoryWriteScope = MemoryScope;

export type MemorySource = "user" | "agent" | "import" | "import-legacy";

/**
 * A memory that may be narrower than the whole account.
 *
 * Every field is optional because only one of them applies, depending on
 * `scope`: a `group` memory carries `groupId`, a `bot` memory carries `botId`,
 * a `conversation` memory carries `conversationId`, and an `account` memory
 * carries none. Storing the owner beside the scope is what makes isolation a
 * filter rather than a convention.
 */
export type MemoryEvidenceRef = {
  readonly conversationId: string;
  readonly entryId?: string;
  readonly excerpt?: string;
  readonly capturedAt: number;
};

export type MemoryItem = {
  id: string;
  text: string;
  kind: MemoryKind;
  scope: MemoryScope;
  tags: string[];
  source: MemorySource;
  confidence: number;
  createdAt: number;
  updatedAt: number;
  lastUsedAt?: number;
  useCount: number;
  revision: number;
  validUntil?: number;
  supersedes?: string;
  evidenceRef?: MemoryEvidenceRef;
  /**
   * Awaiting the owner's confirmation.
   *
   * A bot that learned something proposes it; the user confirms before it can be
   * recalled. A memory the user wrote themselves is never pending. This is the
   * same split Skill Forge uses for skills: the machine proposes, a person
   * enables, so nothing the model wrote enters its own context unasked.
   */
  pending?: boolean;
  /**
   * The memlog event id this memory was mirrored as, when the memlog backend
   * is enabled. memlog's L2 is append-only history; this link lets recall map
   * a memlog hit back to the authoritative item (and lets forget retract it).
   * Absent when memlog is disabled or the mirror has not run yet.
   */
  memlogEventId?: string;
  /** Owner for `conversation` scope. */
  conversationId?: string;
  /** Owner for `bot` scope: the bot that wrote it. */
  botId?: string;
  /** Owner for `group` scope: the group whose transcript it came from. */
  groupId?: string;
};

/**
 * The identity a recall runs as.
 *
 * Isolation is decided by comparing this against each item's owner, so a caller
 * that forgets to pass one gets only `account` memories rather than everything.
 * That default is the safe direction: a missing bot id must not widen visibility.
 */
export type MemoryViewer = {
  /** The conversation the caller is in, when it has one. */
  conversationId?: string;
  /** The bot answering this turn, resolved from the conversation binding. */
  botId?: string;
  /** The group the conversation belongs to, when it is a group chat. */
  groupId?: string;
};

export type MemoryQuery = {
  query?: string;
  kind?: MemoryKind;
  scope?: MemoryScope;
  limit?: number;
  includeExpired?: boolean;
  /** Include memories still awaiting confirmation; default false. */
  includePending?: boolean;
  conversationId?: string;
  botId?: string;
  groupId?: string;
  /**
   * Whether to restrict results to what `viewer` may see. Default true.
   *
   * The admin memory drawer lists everything in the account, so it passes
   * `false` deliberately; an agent turn never does.
   */
  scoped?: boolean;
};

export const MEMORY_KINDS: readonly MemoryKind[] = [
  "fact",
  "preference",
  "person",
  "project",
  "decision",
  "procedure",
  "event",
];

export const MEMORY_SCOPES: readonly MemoryScope[] = ["account", "group", "bot", "conversation"];

/** Scopes accepted when parsing external input, including the legacy name. */
export const MEMORY_INPUT_SCOPES: readonly (MemoryScope | "global")[] = [
  "account",
  "group",
  "bot",
  "conversation",
  "global",
];

/** Maps a stored or imported scope name onto the canonical set. */
export function normalizeScope(value: unknown): MemoryScope {
  if (value === "account" || value === "group" || value === "bot" || value === "conversation") return value;
  // `global` was the pre-multi-bot name for "every conversation in the account".
  if (value === "global") return "account";
  return "account";
}