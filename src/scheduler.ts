import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { NovaConfig } from "./config.ts";
import type { HostRegistry } from "./host-registry.ts";

export type SchedulerOptions = {
  /** How often to look for due work across all shards. */
  intervalMs?: number;
  /** Idle shards are closed again after this long. */
  idleMs?: number;
};

/**
 * Wakes shards that have work due, even when nobody is signed in.
 *
 * A shard is normally opened on demand by an HTTP request. That model breaks
 * for reminders and routines: a user who closes the tab would never be
 * reminded. The scheduler therefore reads each shard's `tasks` table directly
 * (read-only, no host) and opens the host only when a task is due.
 */
export class ShardScheduler {
  private readonly config: NovaConfig;
  private readonly registry: HostRegistry;
  private readonly intervalMs: number;
  private readonly idleMs: number;
  private timer: NodeJS.Timeout | undefined;
  private running = false;
  private closed = false;
  private readonly wokenAt = new Map<string, number>();
  /** When each shard last ran a heartbeat, so it fires on its own cadence. */
  private readonly heartbeatAt = new Map<string, number>();

  constructor(config: NovaConfig, registry: HostRegistry, options: SchedulerOptions = {}) {
    this.config = config;
    this.registry = registry;
    this.intervalMs = options.intervalMs ?? 30_000;
    this.idleMs = options.idleMs ?? 5 * 60_000;
  }

  start(): void {
    if (this.timer || this.closed) return;
    this.timer = setInterval(() => void this.tick(), this.intervalMs);
    this.timer.unref?.();
    void this.tick();
  }

  async stop(): Promise<void> {
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** One pass over every shard. Exposed so tests can drive it deterministically. */
  async tick(): Promise<void> {
    if (this.running || this.closed) return;
    this.running = true;
    try {
      const ids = await this.shardIds();
      for (const id of ids) {
        if (this.closed) return;
        // The heartbeat runs whether or not there is queued work: its job is to
        // notice things the owner has not asked about yet.
        await this.maybeHeartbeat(id);
        const due = await this.hasDueWork(id);
        if (due) {
          await this.registry.acquire(id).catch((error) => {
            console.warn(`[nova] scheduler could not open shard ${id}`, error);
          });
          this.wokenAt.set(id, Date.now());
        } else {
          await this.releaseIfIdle(id);
        }
      }
    } finally {
      this.running = false;
    }
  }

  /**
   * Runs one shard's heartbeat when its interval has elapsed.
   *
   * Failures are reported and swallowed: a heartbeat must never take the
   * scheduler down, and the next tick tries again.
   */
  private async maybeHeartbeat(id: string): Promise<void> {
    if (!this.config.heartbeatEnabled) return;
    const last = this.heartbeatAt.get(id) ?? 0;
    const now = Date.now();
    if (now - last < this.config.heartbeatIntervalMs) return;
    this.heartbeatAt.set(id, now);
    try {
      const host = await this.registry.acquire(id);
      await host.heartbeat(now);
    } catch (error) {
      console.warn(`[nova] heartbeat failed for shard ${id}`, error);
    }
  }

  private async shardIds(): Promise<string[]> {
    const root = join(this.config.dataDir, "users");
    if (!existsSync(root)) return [];
    const entries = await readdir(root, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory() && /^[0-9a-f]{32}$/.test(entry.name))
      .map((entry) => entry.name);
  }

  /** True when the shard has a task that the harness would want to resume. */
  private async hasDueWork(userId: string): Promise<boolean> {
    const dbPath = join(this.config.dataDir, "users", userId, "nova.sqlite");
    if (!existsSync(dbPath)) return false;
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      const rows = db
        .prepare(
          `SELECT record FROM tasks
            WHERE status IN ('pending', 'running', 'waiting', 'sleeping')
            LIMIT 200`,
        )
        .all() as { record: string }[];
      const now = Date.now();
      for (const row of rows) {
        if (isDue(row.record, now)) return true;
      }
      return false;
    } catch {
      // A shard mid-migration or mid-write can fail to open; try again next pass.
      return false;
    } finally {
      db?.close();
    }
  }

  /**
   * Closes a shard this scheduler opened once it has been quiet for a while,
   * but never closes a shard a signed-in user is actively using.
   */
  private async releaseIfIdle(userId: string): Promise<void> {
    const woken = this.wokenAt.get(userId);
    if (woken === undefined) return;
    if (Date.now() - woken < this.idleMs) return;
    if (await this.hasDueWork(userId)) return;
    this.wokenAt.delete(userId);
    await this.registry.close(userId);
  }
}

/**
 * A task record is a JSON blob. pi-durable stores the resume time of a
 * sleeping task at `state.until`; running and pending tasks are due
 * immediately, and a task that waits on a signal has no time of its own.
 */
export function isDue(record: string, now: number): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(record);
  } catch {
    return false;
  }
  if (parsed === null || typeof parsed !== "object") return false;
  const task = parsed as Record<string, unknown>;
  const state = task.state;
  if (state === null || typeof state !== "object") return false;
  const live = state as Record<string, unknown>;
  const status = typeof live.status === "string" ? live.status : "";
  if (status === "pending" || status === "running") return true;
  if (status !== "sleeping") return false;
  const until = live.until;
  if (typeof until !== "number" || !Number.isFinite(until)) return false;
  return until <= now;
}
