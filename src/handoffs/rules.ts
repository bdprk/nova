/**
 * Handoff rules.
 *
 * The product rule is small enough to state in one place, and every branch is
 * pure so a test can hold it still:
 *
 *   - Delegation is a capability the owner grants per bot.
 *   - A receiver must be one of the account's own bots, never the caller.
 *   - A chain stops at depth 2, and one conversation may fan out three times.
 *   - The effective grant is the requested tools intersected with what policy
 *     allows; an empty request means the read-only default.
 *
 * Everything else — durability, approvals, the transcript card — belongs to the
 * runtime, not here.
 */

/** Tools a handoff may use when the caller does not name any. */
export const READ_ONLY_TOOLS = ["read_file", "list_files", "search_files", "fetch_url", "recall"] as const;

/** A caller may hand off at most this many times before a result comes back. */
export const MAX_FANOUT = 3;

/** The deepest chain a handoff may form: direct = 1, one nested hop = 2. */
export const MAX_DEPTH = 2;

/** One call to the model may decomose a request into at most this many tasks. */
export const MAX_ASKS_PER_TURN = 3;

export type HandoffRequest = {
  callerBotId: string;
  callerDelegateEnabled: boolean;
  receiverBotId: string | undefined;
  /** Same-bot delegation is a loop, not a handoff. */
  sameBot: boolean;
  /** 1 for a direct request; a nested handoff is 2. */
  depth: number;
  /** Handoffs from this conversation that are still running. */
  runningFromCaller: number;
  /** Handoffs already made from the same run (turn), finished or running. */
  askedFromRun: number;
};

export type HandoffVerdict = { ok: true } | { ok: false; error: string };

/**
 * Whether one handoff may start.
 *
 * The messages are written for the model, which reads them as a tool error: each
 * says what rule stopped it, so a retry does not repeat the same mistake.
 */
export function checkHandoff(request: HandoffRequest): HandoffVerdict {
  if (!request.callerDelegateEnabled) {
    return { ok: false, error: "This assistant is not allowed to delegate. Enable delegation in its profile first." };
  }
  if (request.receiverBotId === undefined) {
    return { ok: false, error: "No assistant by that name exists in this account." };
  }
  if (request.sameBot) {
    return { ok: false, error: "An assistant cannot delegate a task to itself." };
  }
  if (request.depth > MAX_DEPTH) {
    return { ok: false, error: `A handoff chain may be at most ${MAX_DEPTH} deep.` };
  }
  if (request.runningFromCaller >= MAX_FANOUT) {
    return { ok: false, error: `At most ${MAX_FANOUT} handoffs may run from one conversation at a time.` };
  }
  if (request.askedFromRun >= MAX_ASKS_PER_TURN) {
    return {
      ok: false,
      error: `At most ${MAX_ASKS_PER_TURN} tasks may be handed off in one turn; summarise what came back and stop.`,
    };
  }
  return { ok: true };
}

/**
 * The tools a handoff actually carries.
 *
 * The caller's request widens the read-only default; the guard enforces the
 * union on every receiver tool call, so naming a tool is the only way to add it
 * and a name that policy denies still fails there.
 */
export function resolveGrant(requested: readonly string[] | undefined): string[] {
  // A request widens the read-only default rather than replacing it. Reading is
  // safe for any receiver; a caller has to name each extra capability, and a
  // guard blocks anything not on the resulting list.
  const list = [...READ_ONLY_TOOLS, ...(requested ?? [])];
  return [...new Set(list.map((tool) => tool.trim()).filter((tool) => tool.length > 0))];
}

/**
 * The tools a delegating turn may actually carry.
 *
 * Read-only is always allowed; any other name must appear on the caller bot's
 * allowlist. Requested-but-refused names are returned rather than silently
 * dropped, so the model reads what the owner has not granted.
 */
export function resolveCallerGrant(
  requested: readonly string[] | undefined,
  allowed: readonly string[],
): { granted: string[]; refused: string[] } {
  const wanted = resolveGrant(requested);
  const readOnly = new Set<string>(READ_ONLY_TOOLS);
  return {
    granted: wanted.filter((tool) => readOnly.has(tool) || allowed.includes(tool)),
    refused: wanted.filter((tool) => !readOnly.has(tool) && !allowed.includes(tool)),
  };
}

/**
 * Approvals a channel turn may answer with a plain `y`/`n`.
 *
 * The conversation's own pending approvals, plus those raised inside a receiver
 * session of a handoff running *from* this conversation. Without the second
 * half a delegated write parks in a session the phone user cannot see.
 */
export function approvalsVisibleTo(input: {
  approvals: ReadonlyArray<{ id: string; conversationId: string; tool: string; summary: string; status: string }>;
  handoffs: ReadonlyArray<{ fromConversationId: string; toConversationId: string; status: string }>;
  conversationId: string;
}): Array<{ id: string; tool: string; summary: string }> {
  const delegated = new Set(
    input.handoffs
      .filter((row) => row.fromConversationId === input.conversationId && row.status === "running")
      .map((row) => row.toConversationId),
  );
  return input.approvals
    .filter(
      (item) =>
        item.status === "pending" &&
        (item.conversationId === input.conversationId || delegated.has(item.conversationId)),
    )
    .map((item) => ({ id: item.id, tool: item.tool, summary: item.summary }));
}