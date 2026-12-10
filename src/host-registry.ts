import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { NovaConfig } from "./config.ts";
import { AgentHost } from "./host.ts";

/** Ids come from crypto.randomBytes(16), so anything else is a traversal attempt. */
const USER_ID_PATTERN = /^[0-9a-f]{32}$/;

export type HostRegistryOptions = {
  /** Close a shard after this long without a request. */
  idleMs?: number;
  /** Upper bound on simultaneously open shards. */
  maxHosts?: number;
  /** How often the idle sweeper runs. */
  sweepMs?: number;
  /** Optional per-user config overlay (e.g. per-account model & API key). */
  resolveUserConfig?: (userId: string, config: NovaConfig) => NovaConfig;
};

type Entry = {
  host: AgentHost;
  lastUsed: number;
  config: NovaConfig;
};

export class UnknownAccountError extends Error {
  constructor(id: string) {
    super(`unknown account ${id}`);
  }
}

/**
 * Opens one `AgentHost` per account, lazily, and keeps the number of open
 * shards bounded.
 *
 * Isolation is structural: a host is constructed with a `dataDir` that points
 * at `data/users/<id>/`, so every query it runs can only see that directory.
 * There is no shared table that a forgotten `where` clause could expose.
 */
export class HostRegistry {
  private base: NovaConfig;
  private readonly idleMs: number;
  private readonly maxHosts: number;
  private readonly resolveUserConfig?: (userId: string, config: NovaConfig) => NovaConfig;
  private readonly entries = new Map<string, Entry>();
  private readonly opening = new Map<string, Promise<AgentHost>>();
  private readonly sweeper: NodeJS.Timeout;
  private closed = false;

  constructor(base: NovaConfig, options: HostRegistryOptions = {}) {
    this.base = base;
    this.idleMs = options.idleMs ?? 30 * 60_000;
    this.maxHosts = Math.max(1, options.maxHosts ?? 20);
    this.resolveUserConfig = options.resolveUserConfig;
    const sweepMs = options.sweepMs ?? 60_000;
    this.sweeper = setInterval(() => void this.sweep(), sweepMs);
    this.sweeper.unref?.();
  }

  static shardDir(base: NovaConfig, userId: string): string {
    if (!USER_ID_PATTERN.test(userId)) throw new UnknownAccountError(userId);
    return join(base.dataDir, "users", userId);
  }

  /** The configuration a shard's host should run with. */
  static shardConfig(base: NovaConfig, userId: string): NovaConfig {
    const dataDir = HostRegistry.shardDir(base, userId);
    return { ...base, dataDir, workspaceDir: join(dataDir, "workspace") };
  }

  /** Creates the shard directory structure before the host touches it. */
  static ensureShard(base: NovaConfig, userId: string): string {
    const dir = HostRegistry.shardDir(base, userId);
    for (const sub of ["", "workspace", "skills", "skills-drafts", "mcp", "channels", "logs"]) {
      mkdirSync(join(dir, sub), { recursive: true });
    }
    return dir;
  }

  /**
   * Returns the account's host, opening it on first use. Concurrent callers
   * for the same account share one `open()` call rather than racing to build
   * two hosts over the same SQLite file.
   */
  async acquire(userId: string): Promise<AgentHost> {
    if (this.closed) throw new Error("host registry is closed");
    const existing = this.entries.get(userId);
    if (existing) {
      existing.lastUsed = Date.now();
      return existing.host;
    }
    const pending = this.opening.get(userId);
    if (pending) return pending;
    const opening = this.openShard(userId).finally(() => this.opening.delete(userId));
    this.opening.set(userId, opening);
    return opening;
  }

  private async openShard(userId: string): Promise<AgentHost> {
    await this.evictIfNeeded();
    HostRegistry.ensureShard(this.base, userId);
    const baseShard = HostRegistry.shardConfig(this.base, userId);
    const config = this.resolveUserConfig ? this.resolveUserConfig(userId, baseShard) : baseShard;
    const host = await AgentHost.open(config);
    this.entries.set(userId, { host, lastUsed: Date.now(), config });
    return host;
  }

  /** Reloads a single user's shard if idle so per-user model changes take effect immediately. */
  async reloadUser(userId: string): Promise<boolean> {
    const entry = this.entries.get(userId);
    if (!entry) return true;
    if (await entry.host.hasLiveWork()) return false;
    this.entries.delete(userId);
    await entry.host.close();
    return true;
  }

  /** Number of open shards. */
  size(): number {
    return this.entries.size;
  }

  openIds(): string[] {
    return [...this.entries.keys()];
  }

  configFor(userId: string): NovaConfig {
    const entry = this.entries.get(userId);
    return entry?.config ?? HostRegistry.shardConfig(this.base, userId);
  }

  /** The unsharded base config, for checks that are not about one account. */
  baseConfig(): NovaConfig {
    return this.base;
  }

  /**
   * Replaces the base config, e.g. after an admin changes the model.
   *
   * Existing shards keep their old config until they are closed, so the caller
   * follows this with `reloadAll`.
   */
  setBaseConfig(config: NovaConfig): void {
    this.base = config;
  }

  /**
   * Reopens every idle shard with the current base config.
   *
   * Shards with a running turn or queued submission are left open: they keep
   * the model they started with and pick up the new one the next time they are
   * opened. Returns the ids that were skipped for being busy.
   */
  async reloadIdle(): Promise<string[]> {
    const busy: string[] = [];
    for (const [id, entry] of [...this.entries.entries()]) {
      if (await entry.host.hasLiveWork()) {
        busy.push(id);
        continue;
      }
      await this.close(id);
    }
    return busy;
  }

  /** Closes one shard, if open. Used by admin disable and by the sweeper. */
  async close(userId: string): Promise<void> {
    const entry = this.entries.get(userId);
    if (!entry) return;
    this.entries.delete(userId);
    await entry.host.close().catch((error) => {
      console.warn(`[nova] failed to close shard ${userId}`, error);
    });
  }

  async closeAll(): Promise<void> {
    this.closed = true;
    clearInterval(this.sweeper);
    const ids = [...this.entries.keys()];
    await Promise.all(ids.map((id) => this.close(id)));
  }

  /**
   * Closes the least-recently-used shard until one slot is free.
   *
   * A shard with a turn in flight is never chosen, even if it is the oldest:
   * evicting it would kill work the owner is waiting for. If every shard is
   * busy the registry goes over `maxHosts` for a while instead — a temporary
   * memory cost is cheaper than a silent interruption, and the next attempt
   * evicts once one of them goes idle.
   */
  private async evictIfNeeded(): Promise<void> {
    while (this.entries.size >= this.maxHosts) {
      const candidates = [...this.entries.entries()].sort((a, b) => a[1].lastUsed - b[1].lastUsed);
      let closed = false;
      for (const [id, entry] of candidates) {
        if (await entry.host.hasLiveWork()) continue;
        await this.close(id);
        closed = true;
        break;
      }
      if (!closed) {
        console.warn(`[nova] all ${this.entries.size} open shards are busy; temporarily exceeding ${this.maxHosts}`);
        return;
      }
    }
  }

  /**
   * Closes shards that have been idle past `idleMs`.
   *
   * Same rule as eviction: a busy shard stays open regardless of when it was
   * last touched by an HTTP request, because a channel turn or a goal run does
   * not refresh `lastUsed`.
   */
  private async sweep(): Promise<void> {
    const cutoff = Date.now() - this.idleMs;
    const stale = [...this.entries.entries()]
      .filter(([, entry]) => entry.lastUsed < cutoff)
      .map(([id]) => id);
    for (const id of stale) {
      const entry = this.entries.get(id);
      if (!entry) continue;
      if (await entry.host.hasLiveWork()) continue;
      await this.close(id);
    }
  }
}
