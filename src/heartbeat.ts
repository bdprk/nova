/**
 * Heartbeat: the proactive side of nova.
 *
 * A heartbeat is a cheap check the host runs on an interval: it reads the same
 * committed state the drawer does, decides whether anything is worth the
 * owner's attention, and — if so — writes one notification. It never starts a
 * model run by itself, so it cannot burn tokens just to remind.
 *
 * Three knobs keep it honest: quiet hours, a daily budget, and the fact that
 * the rule "nothing new since last check → stay silent" is a pure function.
 */

export type HeartbeatConfig = {
  /** Whether the heartbeat runs at all. */
  readonly enabled: boolean;
  /** Epoch ms between checks. */
  readonly intervalMs: number;
  /** Local hour the owner is asleep, inclusive start. */
  readonly quietStart: number;
  /** Local hour the owner is awake, exclusive end. */
  readonly quietEnd: number;
  /** Daily budget in USD; the heartbeat stops once today's spend exceeds it. */
  readonly dailyBudgetUsd: number;
};

export type HeartbeatInput = {
  now: number;
  /** Everything that wants attention, from the inbox projection. */
  readonly remindersDue: number;
  readonly approvalsPending: number;
  readonly memoryPending: number;
  readonly routinesFailed: number;
  /** Spend today, in USD, from the ledger. */
  readonly spentTodayUsd: number;
  /** When the last heartbeat wrote a notification, epoch ms. */
  readonly lastHeartbeatAt: number;
};

export type HeartbeatDecision = {
  readonly fire: boolean;
  /** Why, for the log; `fire: false` explains the silence too. */
  readonly reason: string;
  readonly worth: number;
};

/** True when `hour` is inside the owner's quiet window, wrapping midnight. */
export function isQuietHour(hour: number, config: HeartbeatConfig): boolean {
  const { quietStart, quietEnd } = config;
  if (quietStart === quietEnd) return false;
  if (quietStart < quietEnd) return hour >= quietStart && hour < quietEnd;
  // Window wraps midnight, e.g. 23 → 8.
  return hour >= quietStart || hour < quietEnd;
}

/**
 * Decides whether one heartbeat should write a notification.
 *
 * Pure and deterministic: a test can assert every branch without a server, and
 * the host stays a thin adapter over this rule.
 */
export function decideHeartbeat(input: HeartbeatInput, config: HeartbeatConfig): HeartbeatDecision {
  if (!config.enabled) return { fire: false, reason: "heartbeat disabled", worth: 0 };

  const hour = new Date(input.now).getHours();
  if (isQuietHour(hour, config)) return { fire: false, reason: "quiet hours", worth: 0 };

  if (input.spentTodayUsd >= config.dailyBudgetUsd) {
    return { fire: false, reason: "daily budget exhausted", worth: 0 };
  }

  // A heartbeat is not a cron tick: it fires on change, not on time. The last
  // write is a floor so a reminder due at 09:00 is not re-announced at 09:01.
  const quietFor = input.now - input.lastHeartbeatAt;
  const worth =
    input.remindersDue + input.approvalsPending + input.memoryPending + input.routinesFailed;
  if (worth === 0) return { fire: false, reason: "nothing new", worth: 0 };
  if (quietFor < config.intervalMs) return { fire: false, reason: "checked recently", worth };

  return { fire: true, reason: `${worth} item(s) need attention`, worth };
}

/** One line the notification body starts with. */
export function heartbeatLine(input: HeartbeatInput): string {
  const parts: string[] = [];
  if (input.remindersDue > 0) parts.push(`${input.remindersDue} 个提醒到期`);
  if (input.approvalsPending > 0) parts.push(`${input.approvalsPending} 个审批待确认`);
  if (input.memoryPending > 0) parts.push(`${input.memoryPending} 条记忆待确认`);
  if (input.routinesFailed > 0) parts.push(`${input.routinesFailed} 个例行任务出错`);
  return parts.length > 0 ? parts.join("，") : "今天没有需要你处理的事。";
}