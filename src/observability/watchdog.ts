export type WatchdogAction = "healthy" | "nudge" | "fail";

export type WatchdogConfig = {
  /** Idle time without a new checkpoint before nudging the task. */
  readonly nudgeAfterMs: number;
  /** Idle time without a new checkpoint before marking the task stalled/failed. */
  readonly failAfterMs: number;
  /** Consecutive identical tool calls before flagging a loop. */
  readonly maxRepeatedToolCalls: number;
};

export const DEFAULT_WATCHDOG_CONFIG: WatchdogConfig = {
  nudgeAfterMs: 5 * 60 * 1_000,
  failAfterMs: 15 * 60 * 1_000,
  maxRepeatedToolCalls: 4,
};

export type WatchedWorkItem = {
  readonly id: string;
  readonly kind: "goal" | "handoff" | "routine";
  readonly status: "running" | "pending" | "done" | "failed" | "cancelled";
  readonly lastCheckpointAt: number;
  readonly recentTools?: readonly string[];
  readonly nudgedAt?: number;
};

export type WatchdogVerdict = {
  readonly id: string;
  readonly kind: WatchedWorkItem["kind"];
  readonly action: WatchdogAction;
  readonly reason: string;
  readonly idleMs: number;
};

function hasToolLoop(recentTools: readonly string[] | undefined, limit: number): string | undefined {
  if (!recentTools || recentTools.length < limit) return undefined;
  const tail = recentTools.slice(-limit);
  const first = tail[0];
  if (!first) return undefined;
  return tail.every((name) => name === first) ? first : undefined;
}

export function evaluateWatchdogItem(
  item: WatchedWorkItem,
  now = Date.now(),
  config: WatchdogConfig = DEFAULT_WATCHDOG_CONFIG,
): WatchdogVerdict {
  const idleMs = Math.max(0, now - item.lastCheckpointAt);
  if (item.status !== "running") {
    return { id: item.id, kind: item.kind, action: "healthy", reason: "not running", idleMs };
  }

  const loopedTool = hasToolLoop(item.recentTools, config.maxRepeatedToolCalls);
  if (loopedTool) {
    return {
      id: item.id,
      kind: item.kind,
      action: item.nudgedAt ? "fail" : "nudge",
      reason: `repeated tool loop on "${loopedTool}"`,
      idleMs,
    };
  }

  if (idleMs >= config.failAfterMs) {
    return {
      id: item.id,
      kind: item.kind,
      action: "fail",
      reason: `no progress for ${Math.round(idleMs / 1000)}s`,
      idleMs,
    };
  }

  if (idleMs >= config.nudgeAfterMs && !item.nudgedAt) {
    return {
      id: item.id,
      kind: item.kind,
      action: "nudge",
      reason: `idle for ${Math.round(idleMs / 1000)}s`,
      idleMs,
    };
  }

  return { id: item.id, kind: item.kind, action: "healthy", reason: "making progress", idleMs };
}

export function scanWatchdog(
  items: readonly WatchedWorkItem[],
  now = Date.now(),
  config: WatchdogConfig = DEFAULT_WATCHDOG_CONFIG,
): WatchdogVerdict[] {
  return items
    .map((item) => evaluateWatchdogItem(item, now, config))
    .filter((verdict) => verdict.action !== "healthy");
}
