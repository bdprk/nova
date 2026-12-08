import { mkdir, readdir, realpath, rename, rm, stat } from "node:fs/promises";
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

/** The path is well-formed and inside the workspace, but nothing is there. */
export class WorkspaceNotFoundError extends WorkspacePathError {}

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
    // A missing target is a caller mistake, not a server fault: surface it as a
    // path error so every route maps it to 400 instead of a bare 500.
    const real = await realpath(target).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") {
        throw new WorkspaceNotFoundError("Unknown file");
      }
      throw error;
    });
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

/** Normalise a workspace-relative path for storage and comparisons. */
function cleanRelative(input: string): string {
  return input.trim().replace(/\\/g, "/").replace(/^\/+/, "");
}

/**
 * Move or rename an entry. The destination is resolved with `mustExist: false`
 * so a rename can create a new name, and an existing destination is refused
 * instead of silently overwritten — a mistaken paste should not destroy work.
 */
export async function moveEntry(root: string, from: string, to: string): Promise<{ from: string; to: string }> {
  const source = cleanRelative(from);
  const target = cleanRelative(to);
  if (source.length === 0 || target.length === 0) throw new WorkspacePathError("Both paths are required.");
  if (source === target) throw new WorkspacePathError("The new name is the same as the old one.");
  const absoluteFrom = await resolveSafe(root, source, true);
  const absoluteTo = await resolveSafe(root, target, false);
  const info = await stat(absoluteFrom).catch(() => undefined);
  if (!info) throw new WorkspacePathError("Unknown file");
  if (info.isDirectory() && (target === source || target.startsWith(`${source}/`))) {
    throw new WorkspacePathError("A folder cannot be moved inside itself.");
  }
  const clash = await stat(absoluteTo).catch(() => undefined);
  if (clash) throw new WorkspacePathError("Something already exists at that path.");
  await mkdir(dirname(absoluteTo), { recursive: true });
  await rename(absoluteFrom, absoluteTo);
  return { from: source, to: target };
}

/**
 * Delete a file or folder. `recursive` is explicit so deleting a populated
 * folder is never an accident of a mis-typed path; the workspace root itself
 * can never be removed.
 */
export async function removeEntry(root: string, input: string, recursive: boolean): Promise<{ path: string; type: "file" | "dir" }> {
  const clean = cleanRelative(input);
  if (clean.length === 0) throw new WorkspacePathError("A path is required.");
  const absolute = await resolveSafe(root, clean, true);
  if (absolute === (await realpath(root))) throw new WorkspacePathError("The workspace root cannot be deleted.");
  const info = await stat(absolute).catch(() => undefined);
  if (!info) throw new WorkspacePathError("Unknown file");
  const type = info.isDirectory() ? "dir" : "file";
  if (type === "dir" && !recursive) {
    const children = await readdir(absolute);
    if (children.length > 0) throw new WorkspacePathError("This folder is not empty.");
  }
  await rm(absolute, { recursive: type === "dir", force: false });
  return { path: clean, type };
}
