export const DATASET_VERSION = "nova-eval-v2";

/**
 * The acceptance suites and the assertions that must actually run.
 *
 * A suite passes only when the process exits zero, at least one `PASS` line is
 * parsed, and every required assertion appears exactly once. Naming an
 * assertion here is a promise that the scenario still checks the property,
 * not that the file happens to contain a similar phrase.
 */
export const suites = [
  {
    id: "agent-loop",
    file: "scripts/test-agent-loop.mjs",
    args: [],
    coverage: "one tool call, the memory proposal boundary and the transcript",
    required: [
      "the turn is answered",
      "the model's remember call proposed a memory",
      "the proposal can be accepted",
      "an accepted memory becomes knowledge",
    ],
  },
  {
    id: "codemode",
    file: "scripts/test-codemode.mjs",
    args: [],
    coverage: "MCP Code Mode scripts and nested tool calls reaching the transcript",
    required: [
      "the turn is answered",
      "the codemode tool result is committed",
      "the script called MCP twice and returned all results",
      "the flight recorder shows the codemode tool",
    ],
  },
  {
    id: "canvas",
    file: "scripts/test-canvas.mjs",
    args: [],
    coverage: "canvas creation, offline policy and the sandboxed preview",
    required: [
      "the tool created a canvas file",
      "the stored document carries an offline policy",
      "the preview is served",
    ],
  },
  {
    id: "generic-provider",
    file: "scripts/test-generic-provider.mjs",
    args: [],
    coverage: "a custom OpenAI-compatible endpoint saved through the admin API",
    required: ["the generic provider answers"],
  },
  {
    id: "multiuser",
    file: "scripts/test-multiuser.mjs",
    args: [],
    coverage: "account roles, isolation and the shard layout",
    required: [
      "alice is admin",
      "bob is member",
      "one shard per account",
      "no shared nova.sqlite at the root",
    ],
  },
  {
    id: "workspace",
    file: "scripts/test-workspace.mjs",
    args: [],
    coverage: "workspace containment, CRUD and two-account isolation",
    required: [
      "traversal is a 400",
      "bob sees only his own workspace",
      "the new path keeps the content",
    ],
  },
  {
    id: "backup",
    file: "scripts/test-backup.mjs",
    args: [],
    platforms: ["linux", "darwin"],
    coverage: "backup archive, restore and identity/workspace survival",
    required: [
      "the backup script exits cleanly",
      "the archived database still reads",
      "the workspace survives the restore",
    ],
  },
  {
    id: "memory-scope",
    file: "scripts/test-memory-scope.mjs",
    args: [],
    coverage: "bot, group and account memory scopes",
    required: [
      "the memory has bot scope, not account",
      "the memory is stamped with the bound group",
    ],
  },
  {
    id: "memory-mode",
    file: "scripts/test-memory-mode.mjs",
    args: [],
    coverage: "admin memory mode settings and shard reload",
    required: [
      "the saved mode is lexical",
      "the reopened shard enables the vector index",
      "the reopened shard reports rrf",
      "the reopened shard disables the vector index",
    ],
  },
  {
    id: "feedback",
    file: "scripts/test-feedback.mjs",
    args: [],
    coverage: "message feedback, version conflicts, idempotent retries and the metadata export",
    required: [
      "the first vote is accepted",
      "an identical retry returns the original row",
      "a request id cannot change its value",
      "a stale version is rejected",
      "feedback targets an assistant message",
      "the sink receives the trace id",
      "the sink receives a numeric score",
      "the sink receives no message text",
      "feedback is isolated to the account",
    ],
  },
  {
    id: "inbox",
    file: "scripts/test-inbox.mjs",
    args: [],
    coverage: "the activity inbox, done/snooze decisions and the heartbeat",
    required: [
      "inbox shows the proposal",
      "a snoozed item is not shown now",
      "the heartbeat wrote one unread notification",
    ],
  },
  {
    id: "groups",
    file: "scripts/test-groups.mjs",
    args: [],
    retries: 1,
    coverage: "bot groups, mention routing, roster repair and cross-account refusal",
    required: [
      "the group is created",
      "the mention selected Atlas",
      "the chat still resolves its group",
      "another account cannot bind to this group",
    ],
  },
  {
    id: "handoff",
    file: "scripts/test-handoff.mjs",
    args: ["--import", "tsx"],
    coverage: "bot-to-bot delegation, evidence and the audit row",
    required: [
      "the parent answers with the receiver's finding",
      "the handoff is done",
      "the handoff records depth 1",
    ],
  },
  {
    id: "handoff-approval",
    file: "scripts/test-handoff-approval.mjs",
    args: ["--import", "tsx"],
    coverage: "a delegated write parks on a durable approval",
    required: [
      "the approval is decided from the caller side",
      "the approved write happened",
    ],
  },
  {
    id: "handoff-group",
    file: "scripts/test-handoff-group.mjs",
    args: ["--import", "tsx"],
    coverage: "handoffs stay inside their group and use separate receiver sessions",
    required: [
      "each group produced one handoff",
      "the two groups use different receiver sessions",
    ],
  },
  {
    id: "handoff-cancel",
    file: "scripts/test-handoff-cancel.mjs",
    args: ["--import", "tsx"],
    coverage: "caller abort settles the delegated row and its card",
    required: ["the handoff settles cancelled", "the card settles cancelled"],
  },
  {
    id: "handoff-budget",
    file: "scripts/test-handoff-budget.mjs",
    args: ["--import", "tsx"],
    coverage: "token and wall-clock budgets settle a delegation as failed",
    required: ["the token overrun is failed", "the timeout is failed"],
  },
  {
    id: "handoff-grant",
    file: "scripts/test-handoff-grant.mjs",
    args: ["--import", "tsx"],
    coverage: "a delegated tool outside the grant is reported and mints no approval",
    required: [
      "the receiver got the task",
      "the refused call is reported to the receiver",
      "no approval was minted for an out-of-grant tool",
      "the handoff still finishes",
    ],
  },
  {
    id: "handoff-queue",
    file: "scripts/test-handoff-queue.mjs",
    args: ["--import", "tsx"],
    coverage: "per-receiver queueing never runs two tasks at once",
    required: [
      "the receiver never ran two tasks at once",
      "both used the same receiver session",
    ],
  },
  {
    id: "handoff-restart",
    file: "scripts/test-handoff-restart.mjs",
    args: ["--import", "tsx"],
    coverage: "a crash leaves no running handoff behind and a fresh one proceeds",
    required: [
      "the dead process' row was settled",
      "a fresh handoff is not blocked by the stale row",
    ],
  },
  {
    id: "recovery",
    file: "scripts/test-recovery.mjs",
    args: [],
    coverage: "conversations, memory and the audit trail survive SIGKILL",
    required: ["conversation survived", "memory survived", "audit log survived"],
  },
  {
    id: "runtime",
    file: "scripts/test-runtime.mjs",
    args: ["--import", "tsx"],
    coverage: "runtime paths, restart-required saves and the live process",
    required: [
      "the settings file is outside the shard",
      "a relative data directory is refused",
      "the live process keeps its old path",
    ],
  },
];

/** Files every suite depends on, hashed into the report for code identity. */
export const commonFixtures = ["scripts/lib/nova-harness.mjs"];