import { mkdir, readFile, readdir, realpath, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { defineExtension, defineTool, section } from "@earendil-works/pi-durable";
import { bool, int, obj, opt, str } from "@earendil-works/pi-schema";
import { approvalGate } from "./approval.ts";

const MAX_WRITE_BYTES = 2 * 1024 * 1024;
const MAX_SEARCH_FILE_BYTES = 512 * 1024;
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", ".cache"]);

function inside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

async function resolveSafe(root: string, input: string, mustExist: boolean): Promise<string> {
  const text = input.trim();
  if (text.length === 0) return root;
  if (isAbsolute(text) || /^[A-Za-z]:[\\/]/.test(text)) {
    throw new Error("Use a path relative to the workspace.");
  }
  const target = resolve(root, text);
  if (!inside(root, target)) throw new Error("Path escapes the workspace.");
  const rootReal = await realpath(root);
  if (!inside(rootReal, target)) throw new Error("Path escapes the workspace.");
  if (mustExist) {
    const real = await realpath(target);
    if (!inside(rootReal, real)) throw new Error("Path escapes the workspace through a link.");
    return real;
  }
  let probe = dirname(target);
  while (probe !== root && probe.startsWith(root)) {
    try {
      const real = await realpath(probe);
      if (!inside(rootReal, real)) throw new Error("Path escapes the workspace through a link.");
      break;
    } catch {
      probe = dirname(probe);
    }
  }
  return target;
}

function errorResult(text: string) {
  return { isError: true, output: [{ type: "text" as const, text }] };
}

async function listTree(root: string, base: string, depth: number): Promise<{ text: string; count: number }> {
  const lines: string[] = [];
  let count = 0;
  const walk = async (dir: string, prefix: string, remaining: number): Promise<void> => {
    if (remaining < 0 || count > 500) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (count > 500) return;
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        lines.push(`${prefix}${entry.name}/`);
        count++;
        if (remaining > 0) await walk(full, `${prefix}  `, remaining - 1);
      } else if (entry.isFile()) {
        let size = 0;
        try {
          size = (await stat(full)).size;
        } catch {
          // ignore
        }
        lines.push(`${prefix}${entry.name} (${size} bytes)`);
        count++;
      }
    }
  };
  await walk(base, "", depth);
  return { text: lines.length === 0 ? "(empty directory)" : lines.join("\n"), count };
}

export function createFilesExtension(workspaceDir: string) {
  return defineExtension({
    name: "aedot-files",
    sections: [
      section("workspace", () => {
        return [
          `Your private file workspace is ${workspaceDir}.`,
          "Use list_files, read_file, write_file, edit_file, and search_files to work with notes and small projects there.",
          "Paths are relative to the workspace; absolute paths and `..` are rejected.",
          "Before overwriting or deleting content, confirm with the user in the conversation.",
        ].join("\n");
      }),
    ],
    tools: [
      defineTool({
        name: "list_files",
        description: "List files and directories in the personal workspace. Skips node_modules, .git, dist, and .cache.",
        parameters: obj({
          path: opt(str({ description: "Relative directory path; defaults to the workspace root." })),
          depth: opt(int({ minimum: 0, maximum: 6 , description: "How many levels to descend (default 2)."})),
        }),
        execute: async (args) => {
          const root = await resolveSafe(workspaceDir, "", true);
          const base = await resolveSafe(workspaceDir, args.path ?? "", true);
          const { text, count } = await listTree(root, base, args.depth ?? 2);
          return {
            output: [{ type: "text", text: text + (count > 500 ? "\n... truncated at 500 entries" : "") }],
            details: { path: relative(root, base) || ".", count },
          };
        },
      }),
      defineTool({
        name: "read_file",
        description: "Read a UTF-8 text file from the workspace. Use a relative path.",
        parameters: obj({
          path: str({ description: "Relative file path.", minLength: 1 }),
          max_bytes: opt(int({ minimum: 1, maximum: 262_144 , description: "Maximum bytes to read (default 65536)."})),
        }),
        execute: async (args) => {
          const max = args.max_bytes ?? 65_536;
          let target: string;
          try {
            target = await resolveSafe(workspaceDir, args.path, true);
          } catch (error) {
            return errorResult(error instanceof Error ? error.message : String(error));
          }
          const info = await stat(target);
          if (!info.isFile()) return errorResult(`${args.path} is not a file.`);
          const buffer = await readFile(target);
          if (buffer.includes(0)) return errorResult(`${args.path} looks like a binary file.`);
          const sliced = buffer.subarray(0, max);
          const text = sliced.toString("utf8");
          const truncated = buffer.length > sliced.length;
          return {
            output: [
              {
                type: "text",
                text: text + (truncated ? `\n\n... truncated at ${sliced.length} of ${buffer.length} bytes` : ""),
              },
            ],
            details: { path: args.path, bytes: buffer.length, truncated },
          };
        },
      }),
      defineTool({
        name: "write_file",
        description:
          "Create or replace a UTF-8 text file in the workspace. Creates parent directories. Ask the user before replacing a file that already has content unless they asked for it.",
        parameters: obj({
          path: str({ description: "Relative file path.", minLength: 1 }),
          content: str({ description: "Full text to write.", maxLength: MAX_WRITE_BYTES }),
          append: opt(bool({ description: "Append instead of replacing (default false)." })),
        }),
        replay: "safe",
        execute: async (args, api, context) => {
          const bytes = Buffer.byteLength(args.content, "utf8");
          if (bytes > MAX_WRITE_BYTES) return errorResult(`Content is larger than ${MAX_WRITE_BYTES} bytes.`);
          let target: string;
          try {
            target = await resolveSafe(workspaceDir, args.path, false);
          } catch (error) {
            return errorResult(error instanceof Error ? error.message : String(error));
          }
          const exists = await stat(target).then((info) => info.isFile()).catch(() => false);
          if (exists) {
            const gate = await approvalGate(api, context, {
              tool: "write_file",
              summary: `${args.append ? "Append to" : "Overwrite"} ${relative(workspaceDir, target)}`,
              arguments: { path: args.path, append: args.append ?? false, bytes },
            });
            if (gate.kind === "park") return gate.park as never;
            if (gate.kind !== "allowed") return errorResult(gate.message);
          }
          await mkdir(dirname(target), { recursive: true });
          if (args.append) {
            const previous = await readFile(target).catch(() => Buffer.alloc(0));
            await writeFile(target, Buffer.concat([previous, Buffer.from(args.content, "utf8")]));
          } else {
            await writeFile(target, args.content, "utf8");
          }
          return {
            output: [{ type: "text", text: `${args.append ? "Appended" : "Wrote"} ${bytes} bytes to ${args.path}.` }],
            details: { path: args.path, bytes, append: args.append ?? false },
          };
        },
      }),
      defineTool({
        name: "edit_file",
        description:
          "Replace an exact text fragment in a workspace file. Fails when the fragment is missing or ambiguous unless replace_all is true.",
        parameters: obj({
          path: str({ description: "Relative file path.", minLength: 1 }),
          old_text: str({ description: "Exact text to replace.", minLength: 1 }),
          new_text: str({ description: "Replacement text." }),
          replace_all: opt(bool({ description: "Replace every occurrence (default false)." })),
        }),
        replay: "safe",
        execute: async (args, api, context) => {
          let target: string;
          try {
            target = await resolveSafe(workspaceDir, args.path, true);
          } catch (error) {
            return errorResult(error instanceof Error ? error.message : String(error));
          }
          const gate = await approvalGate(api, context, {
            tool: "edit_file",
            summary: `Edit ${relative(workspaceDir, target)}`,
            arguments: {
              path: args.path,
              replace_all: args.replace_all ?? false,
              old_text: args.old_text.slice(0, 300),
              new_text: args.new_text.slice(0, 300),
            },
          });
          if (gate.kind === "park") return gate.park as never;
          if (gate.kind !== "allowed") return errorResult(gate.message);
          const original = await readFile(target, "utf8");
          const matches = original.split(args.old_text).length - 1;
          if (matches === 0) return errorResult("The old_text fragment was not found.");
          if (matches > 1 && !args.replace_all) {
            return errorResult(`The fragment appears ${matches} times; pass replace_all to replace every occurrence.`);
          }
          const updated = args.replace_all
            ? original.split(args.old_text).join(args.new_text)
            : original.replace(args.old_text, args.new_text);
          await writeFile(target, updated, "utf8");
          return {
            output: [{ type: "text", text: `Replaced ${args.replace_all ? matches : 1} occurrence(s) in ${args.path}.` }],
            details: { path: args.path, occurrences: args.replace_all ? matches : 1 },
          };
        },
      }),
      defineTool({
        name: "search_files",
        description: "Search text files in the workspace for a literal string and return file names and line numbers.",
        parameters: obj({
          query: str({ description: "Text to search for.", minLength: 1, maxLength: 200 }),
          path: opt(str({ description: "Relative directory to search; defaults to the whole workspace." })),
          max_results: opt(int({ minimum: 1, maximum: 100 , description: "Maximum matches (default 30)."})),
        }),
        execute: async (args) => {
          let base: string;
          try {
            base = await resolveSafe(workspaceDir, args.path ?? "", true);
          } catch (error) {
            return errorResult(error instanceof Error ? error.message : String(error));
          }
          const needle = args.query.toLowerCase();
          const max = args.max_results ?? 30;
          const results: string[] = [];
          let scanned = 0;
          const walk = async (dir: string): Promise<void> => {
            if (results.length >= max || scanned > 2_000) return;
            let entries;
            try {
              entries = await readdir(dir, { withFileTypes: true });
            } catch {
              return;
            }
            for (const entry of entries) {
              if (results.length >= max) return;
              if (SKIP_DIRS.has(entry.name)) continue;
              const full = join(dir, entry.name);
              if (entry.isDirectory()) {
                await walk(full);
                continue;
              }
              if (!entry.isFile()) continue;
              const info = await stat(full).catch(() => undefined);
              if (!info || info.size > MAX_SEARCH_FILE_BYTES) continue;
              scanned++;
              const text = await readFile(full, "utf8").catch(() => undefined);
              if (text?.includes(" ")) continue;
              if (!text) continue;
              const lines = text.split(/\r?\n/);
              for (let index = 0; index < lines.length && results.length < max; index++) {
                const line = lines[index] ?? "";
                if (line.toLowerCase().includes(needle)) {
                  const snippet = line.length > 240 ? `${line.slice(0, 240)}...` : line;
                  results.push(`${relative(workspaceDir, full)}:${index + 1}: ${snippet}`);
                }
              }
            }
          };
          await walk(base);
          return {
            output: [
              {
                type: "text",
                text: results.length === 0 ? `No matches for "${args.query}".` : results.join("\n"),
              },
            ],
            details: { matches: results.length, filesScanned: scanned },
          };
        },
      }),
    ],
  });
}
