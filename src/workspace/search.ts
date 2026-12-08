import { readFile, readdir, stat } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { resolveSafe } from "./paths.ts";

const MAX_FILE_BYTES = 512 * 1024;
const MAX_SCANNED_FILES = 2_000;
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", ".cache"]);

export type WorkspaceMatch = {
  path: string;
  line: number;
  text: string;
};

export type WorkspaceSearchResult = {
  query: string;
  matches: WorkspaceMatch[];
  filesScanned: number;
  truncated: boolean;
};

/**
 * Literal, case-insensitive text search over the workspace.
 *
 * The agent's `search_files` tool and the browser drawer share this walker, so
 * a file the UI can find is exactly a file the agent can find. It is bounded in
 * both files scanned and bytes read per file, and it never follows symlinks out
 * of the workspace because `resolveSafe` refuses the starting point.
 */
export async function searchWorkspace(
  root: string,
  query: string,
  options: { dir?: string; maxResults?: number } = {},
): Promise<WorkspaceSearchResult> {
  const needle = query.trim().toLowerCase();
  const maxResults = options.maxResults ?? 30;
  if (needle.length === 0) {
    return { query: "", matches: [], filesScanned: 0, truncated: false };
  }
  const base = await resolveSafe(root, options.dir ?? "", true);
  const matches: WorkspaceMatch[] = [];
  let filesScanned = 0;
  let truncated = false;

  const walk = async (dir: string): Promise<void> => {
    if (matches.length >= maxResults) {
      truncated = true;
      return;
    }
    if (filesScanned > MAX_SCANNED_FILES) {
      truncated = true;
      return;
    }
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => undefined);
    if (!entries) return;
    for (const entry of entries) {
      if (matches.length >= maxResults) {
        truncated = true;
        return;
      }
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
        continue;
      }
      if (!entry.isFile()) continue;
      const info = await stat(full).catch(() => undefined);
      if (!info || info.size > MAX_FILE_BYTES) continue;
      filesScanned += 1;
      const text = await readFile(full, "utf8").catch(() => undefined);
      if (!text || text.includes("\u0000")) continue;
      const path = relative(root, full).split(sep).join("/");
      const lines = text.split(/\r?\n/);
      for (let index = 0; index < lines.length && matches.length < maxResults; index += 1) {
        const line = lines[index] ?? "";
        if (!line.toLowerCase().includes(needle)) continue;
        matches.push({ path, line: index + 1, text: line.length > 240 ? `${line.slice(0, 240)}…` : line });
      }
    }
  };

  await walk(base);
  return { query: query.trim(), matches, filesScanned, truncated };
}
