import { readdir, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/**
 * Path containment for the private workspace.
 *
 * One implementation is shared by the agent's file tools and the browser's
 * workspace API, so a traversal that the UI rejects can never be reached by a
 * tool call (or the reverse). Absolute paths are refused outright rather than
 * silently joined, because "C:\Users\..." inside a workspace request is always
 * a mistake or an attack.
 */
export class WorkspacePathError extends Error {}

export function inside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export async function resolveSafe(root: string, input: string, mustExist: boolean): Promise<string> {
  const text = input.trim();
  if (text.length === 0) return root;
  if (isAbsolute(text) || /^[A-Za-z]:[\\/]/.test(text)) {
    throw new WorkspacePathError("Use a path relative to the workspace.");
  }
  const target = resolve(root, text);
  if (!inside(root, target)) throw new WorkspacePathError("Path escapes the workspace.");
  const rootReal = await realpath(root);
  if (!inside(rootReal, target)) throw new WorkspacePathError("Path escapes the workspace.");
  if (mustExist) {
    const real = await realpath(target);
    if (!inside(rootReal, real)) throw new WorkspacePathError("Path escapes the workspace through a link.");
    return real;
  }
  let probe = dirname(target);
  while (probe !== root && probe.startsWith(root)) {
    try {
      const real = await realpath(probe);
      if (!inside(rootReal, real)) throw new WorkspacePathError("Path escapes the workspace through a link.");
      break;
    } catch {
      probe = dirname(probe);
    }
  }
  return target;
}

export type WorkspaceEntry = {
  name: string;
  path: string;
  type: "file" | "dir";
  size: number;
  updatedAt: number;
};

const DEFAULT_SKIP = new Set(["node_modules", ".git", "dist", ".cache"]);

/**
 * One directory listing, never recursive. The browser walks the tree one level
 * at a time, so a workspace with a large folder cannot block a request.
 */
export async function listDirectory(
  root: string,
  dir: string,
  options: { skip?: Set<string>; limit?: number } = {},
): Promise<WorkspaceEntry[]> {
  const skip = options.skip ?? DEFAULT_SKIP;
  const limit = options.limit ?? 500;
  const base = await resolveSafe(root, dir, true).catch((error) => {
    throw error instanceof WorkspacePathError ? error : new WorkspacePathError("Unknown directory");
  });
  const info = await stat(base);
  if (!info.isDirectory()) throw new Error("Not a directory.");
  const entries = await readdir(base, { withFileTypes: true }).catch(() => []);
  const rows: WorkspaceEntry[] = [];
  for (const entry of entries) {
    if (rows.length >= limit) break;
    if (skip.has(entry.name)) continue;
    const full = join(base, entry.name);
    const statInfo = await stat(full).catch(() => undefined);
    if (!statInfo) continue;
    const type = statInfo.isDirectory() ? "dir" : statInfo.isFile() ? "file" : undefined;
    if (!type) continue;
    rows.push({
      name: entry.name,
      path: relative(root, full).split(sep).join("/"),
      type,
      size: type === "file" ? statInfo.size : 0,
      updatedAt: Math.round(statInfo.mtimeMs),
    });
  }
  rows.sort((a, b) => Number(b.type === "dir") - Number(a.type === "dir") || a.name.localeCompare(b.name));
  return rows;
}
