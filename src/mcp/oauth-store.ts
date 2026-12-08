import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { McpOAuthServerStore, McpOAuthState } from "@earendil-works/pi-mcp/oauth";

const LOCK_STALE_MS = 30_000;
const LOCK_WAIT_MS = 10_000;
const LOCK_POLL_MS = 100;

export type FileOAuthStoreOptions = {
  /** How long to wait for another process to release the refresh lock. */
  lockWaitMs?: number;
  /** How old a lock file must be before it is treated as abandoned. */
  lockStaleMs?: number;
  lockPollMs?: number;
};

/**
 * OAuth state for one MCP server, stored in the account's own shard.
 *
 * Tokens never leave the account directory, and the refresh lock is a file so a
 * second process cannot rotate the same refresh token and lose the grant.
 */
export class FileOAuthStore implements McpOAuthServerStore {
  private readonly path: string;
  private readonly lockPath: string;
  private readonly lockWaitMs: number;
  private readonly lockStaleMs: number;
  private readonly lockPollMs: number;

  constructor(directory: string, serverName: string, options: FileOAuthStoreOptions = {}) {
    const safe = serverName.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 80);
    this.path = join(directory, `${safe}.json`);
    this.lockPath = `${this.path}.lock`;
    this.lockWaitMs = options.lockWaitMs ?? LOCK_WAIT_MS;
    this.lockStaleMs = options.lockStaleMs ?? LOCK_STALE_MS;
    this.lockPollMs = options.lockPollMs ?? LOCK_POLL_MS;
  }

  async load(): Promise<McpOAuthState | undefined> {
    try {
      const text = await readFile(this.path, "utf8");
      return JSON.parse(text) as McpOAuthState;
    } catch {
      return undefined;
    }
  }

  async save(state: McpOAuthState): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    const temporary = `${this.path}.${process.pid}.${Date.now()}.tmp`;
    // Tokens are credentials: owner-only on POSIX, inherited ACL on Windows.
    await writeFile(temporary, JSON.stringify(state, null, 2), { mode: 0o600 });
    await rename(temporary, this.path);
  }

  async withRefreshLock<T>(fn: () => Promise<T>): Promise<T> {
    const started = Date.now();
    for (;;) {
      try {
        await writeFile(this.lockPath, `${process.pid} ${Date.now()}`, { flag: "wx", mode: 0o600 });
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        if (await this.lockIsStale()) {
          await rm(this.lockPath, { force: true }).catch(() => undefined);
          continue;
        }
        if (Date.now() - started > this.lockWaitMs) {
          throw new Error("Another nova process is refreshing these MCP credentials; try again.");
        }
        await new Promise((resolve) => setTimeout(resolve, this.lockPollMs));
      }
    }
    try {
      return await fn();
    } finally {
      await rm(this.lockPath, { force: true }).catch(() => undefined);
    }
  }

  private async lockIsStale(): Promise<boolean> {
    try {
      const info = await stat(this.lockPath);
      return Date.now() - info.mtimeMs > this.lockStaleMs;
    } catch {
      return true;
    }
  }
}
