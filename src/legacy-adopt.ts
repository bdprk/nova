import { existsSync, mkdirSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { NovaConfig } from "./config.ts";
import { HostRegistry } from "./host-registry.ts";

/**
 * Names that used to live directly under `data/` when nova served one agent.
 * The shard layout keeps the same names one level deeper, so a move is enough;
 * nothing is rewritten.
 */
const SHARD_ENTRIES = [
  "nova.sqlite",
  "nova.sqlite-wal",
  "nova.sqlite-shm",
  "memory-vectors.sqlite",
  "workspace",
  "skills",
  "skills-drafts",
  "mcp",
  "channels",
  "logs",
  "policy.json",
  "persona.json",
];

const MARKER = ".legacy-adopted";

export type AdoptResult = {
  adopted: boolean;
  moved: string[];
};

function isEmptyDir(path: string): boolean {
  try {
    return statSync(path).isDirectory() && readdirSync(path).length === 0;
  } catch {
    return false;
  }
}

/** Moves the children of `from` into `to` without overwriting anything. */
function mergeInto(from: string, to: string): string[] {
  const moved: string[] = [];
  mkdirSync(to, { recursive: true });
  for (const name of readdirSync(from)) {
    const source = join(from, name);
    const target = join(to, name);
    if (existsSync(target)) {
      if (isEmptyDir(target) && statSync(source).isDirectory()) {
        for (const child of mergeInto(source, target)) moved.push(join(name, child));
      }
      continue;
    }
    renameSync(source, target);
    moved.push(name);
  }
  return moved;
}

/**
 * A pre-multi-user install kept its database and workspace directly under
 * `data/`. After the shard split those files are invisible to every account,
 * so the first account created on an upgraded install takes them over.
 *
 * The move only happens when `data/users/` has no other account, which makes
 * it impossible for a second registration to claim someone else's data. A
 * marker file records the decision so a later registration cannot retry after
 * the first account has been deleted.
 */
export function adoptLegacyShard(config: NovaConfig, userId: string): AdoptResult {
  const marker = join(config.dataDir, MARKER);
  if (existsSync(marker)) return { adopted: false, moved: [] };

  const usersDir = join(config.dataDir, "users");
  const others = existsSync(usersDir)
    ? readdirSync(usersDir, { withFileTypes: true }).filter(
        (entry) => entry.isDirectory() && entry.name !== userId,
      )
    : [];
  if (others.length > 0) return { adopted: false, moved: [] };

  const shardDir = HostRegistry.shardDir(config, userId);
  const moved: string[] = [];
  for (const name of SHARD_ENTRIES) {
    const source = join(config.dataDir, name);
    if (!existsSync(source)) continue;
    const target = join(shardDir, name);
    if (existsSync(target)) {
      if (statSync(source).isDirectory() && isEmptyDir(target)) {
        moved.push(...mergeInto(source, target));
      }
      continue;
    }
    mkdirSync(shardDir, { recursive: true });
    renameSync(source, target);
    moved.push(name);
  }

  if (moved.length === 0) return { adopted: false, moved };
  mkdirSync(config.dataDir, { recursive: true });
  writeFileSync(marker, `${new Date().toISOString()} ${userId}\n`);
  return { adopted: true, moved };
}
