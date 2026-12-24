import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { HttpError } from "../http.ts";

export type SkillManifest = {
  id: string;
  name: string;
  description: string;
  version?: string;
  author?: string;
  tags: string[];
  allowedTools: string[];
  entryPath: string;
  dir: string;
  enabled: boolean;
  updatedAt: number;
};

export type SkillError = {
  path: string;
  error: string;
};

/** A skill id is already taken; the API maps this to 409. */
export class SkillAlreadyExistsError extends Error {
  constructor(id: string) {
    super(`Skill "${id}" already exists.`);
    this.name = "SkillAlreadyExistsError";
  }
}

const ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const MAX_ID_LENGTH = 64;
const SKILL_FILE = "SKILL.md";
const MAX_NAME_LENGTH = 120;
const MAX_DESCRIPTION_LENGTH = 1_000;
const MAX_TAGS = 12;
const MAX_TAG_LENGTH = 40;
const MAX_ALLOWED_TOOLS = 50;

function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT";
}

function slugify(input: string): string {
  return input
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .slice(0, MAX_ID_LENGTH);
}

function sanitizeId(input: string): string {
  const raw = input.trim();
  if (raw.length === 0) throw new HttpError(400, "Skill id is empty.");
  if (raw.includes("/") || raw.includes("\\") || raw.includes("..") || raw.includes("\0")) {
    throw new HttpError(400, `Invalid skill id "${input}": path separators and ".." are not allowed.`);
  }
  const id = slugify(raw);
  if (!ID_PATTERN.test(id)) {
    throw new HttpError(400, `Invalid skill id "${input}". Use letters, digits, "_" and "-" (maximum 64 characters).`);
  }
  return id;
}

function stringList(value: unknown): string[] {
  if (Array.isArray(value)) {
    return [...new Set(value.filter((item): item is string => typeof item === "string").map((item) => item.trim()).filter((item) => item.length > 0))];
  }
  if (typeof value === "string") {
    return value
      .split(",")
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
  }
  return [];
}

function booleanValue(value: unknown, fallback: boolean): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (normalized === "true") return true;
    if (normalized === "false") return false;
  }
  return fallback;
}

/**
 * Rejects a frontmatter field that is present with the wrong type instead of
 * silently dropping it.
 *
 * A skill whose `tags` is a bare string, or whose `enabled` is `"yes"`, used to
 * load with that field quietly ignored, which made a broken manifest look fine
 * in the UI. Unknown keys are still allowed: `license`, `metadata` and similar
 * are common in hand-written skills.
 */
function expectString(data: Record<string, unknown>, key: string, max: number): string | undefined {
  const value = data[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new Error(`SKILL.md frontmatter "${key}" must be a string.`);
  const trimmed = value.trim();
  if (trimmed.length > max) throw new Error(`SKILL.md frontmatter "${key}" is longer than ${max} characters.`);
  return trimmed;
}

function expectList(data: Record<string, unknown>, keys: readonly string[], maxItems: number, maxItem: number): string[] {
  const key = keys.find((candidate) => data[candidate] !== undefined);
  if (key === undefined) return [];
  const value = data[key];
  if (typeof value !== "string" && !Array.isArray(value)) {
    throw new Error(`SKILL.md frontmatter "${key}" must be a list of strings.`);
  }
  if (Array.isArray(value) && value.some((item) => typeof item !== "string")) {
    throw new Error(`SKILL.md frontmatter "${key}" must contain only strings.`);
  }
  const items = stringList(value);
  if (items.length > maxItems) throw new Error(`SKILL.md frontmatter "${key}" has more than ${maxItems} entries.`);
  const tooLong = items.find((item) => item.length > maxItem);
  if (tooLong !== undefined) {
    throw new Error(`SKILL.md frontmatter "${key}" entry "${tooLong.slice(0, 40)}…" is longer than ${maxItem} characters.`);
  }
  return items;
}

function unescapeDoubleQuoted(value: string): string {
  return value.replace(/\\(["\\ntr])/g, (_match, escaped: string) => {
    if (escaped === "n") return "\n";
    if (escaped === "t") return "\t";
    if (escaped === "r") return "\r";
    return escaped;
  });
}

function stripComment(value: string): string {
  let quote: '"' | "'" | undefined;
  for (let index = 0; index < value.length; index++) {
    const character = value[index] ?? "";
    if (quote !== undefined) {
      if (character === quote && value[index - 1] !== "\\") quote = undefined;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      continue;
    }
    if (character === "#" && (index === 0 || /\s/.test(value[index - 1] ?? ""))) {
      return value.slice(0, index).trim();
    }
  }
  return value.trim();
}

function splitInlineList(value: string): string[] {
  const parts: string[] = [];
  let current = "";
  let quote: '"' | "'" | undefined;
  for (let index = 0; index < value.length; index++) {
    const character = value[index] ?? "";
    if (quote !== undefined) {
      current += character;
      if (character === quote && value[index - 1] !== "\\") quote = undefined;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      current += character;
      continue;
    }
    if (character === ",") {
      const part = current.trim();
      if (part.length > 0) parts.push(part);
      current = "";
      continue;
    }
    current += character;
  }
  const last = current.trim();
  if (last.length > 0) parts.push(last);
  return parts;
}

function parseScalar(value: string): string | string[] {
  const text = stripComment(value.trim());
  if (text.startsWith("[") && text.endsWith("]")) {
    return splitInlineList(text.slice(1, -1)).map((item) => {
      const parsed = parseScalar(item);
      return Array.isArray(parsed) ? parsed.join(", ") : parsed;
    });
  }
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) {
    return unescapeDoubleQuoted(text.slice(1, -1));
  }
  if (text.length >= 2 && text.startsWith("'") && text.endsWith("'")) {
    return text.slice(1, -1).replace(/''/g, "'");
  }
  return stripComment(text);
}

function parseNestedBlock(lines: readonly string[]): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  let baseIndent = Number.POSITIVE_INFINITY;
  for (const line of lines) {
    if (line.trim().length === 0) continue;
    baseIndent = Math.min(baseIndent, (line.match(/^\s*/)?.[0].length ?? 0));
  }
  if (!Number.isFinite(baseIndent)) return result;
  for (const line of lines) {
    if (line.trim().length === 0) continue;
    const trimmed = line.slice(Math.min(baseIndent, line.length));
    const match = /^([A-Za-z0-9_.-]+)[ \t]*:[ \t]*(.*)$/.exec(trimmed);
    if (!match) continue;
    result[match[1] ?? ""] = parseScalar((match[2] ?? "").trim());
  }
  return result;
}

function parseYamlBlock(text: string): Record<string, unknown> {
  const lines = text.split(/\r?\n/);
  const data: Record<string, unknown> = {};
  let index = 0;
  while (index < lines.length) {
    const line = lines[index] ?? "";
    if (line.trim().length === 0 || line.trimStart().startsWith("#")) {
      index++;
      continue;
    }
    const match = /^([A-Za-z0-9_.-]+)[ \t]*:[ \t]*(.*)$/.exec(line);
    if (!match) {
      index++;
      continue;
    }
    const key = match[1] ?? "";
    const rawValue = (match[2] ?? "").trim();
    if (/^[|>][+-]?$/.test(rawValue)) {
      const folded = rawValue.startsWith(">");
      const collected: string[] = [];
      let minimumIndent = Number.POSITIVE_INFINITY;
      index++;
      while (index < lines.length) {
        const entry = lines[index] ?? "";
        if (entry.trim().length > 0 && !/^\s/.test(entry)) break;
        if (entry.trim().length > 0) minimumIndent = Math.min(minimumIndent, entry.match(/^\s*/)?.[0].length ?? 0);
        collected.push(entry);
        index++;
      }
      const indent = Number.isFinite(minimumIndent) ? minimumIndent : 0;
      const parts = collected.map((entry) => entry.slice(Math.min(indent, entry.match(/^\s*/)?.[0].length ?? 0)));
      data[key] = folded ? parts.join(" ").trim() : parts.join("\n").replace(/\n+$/, "");
      continue;
    }
    if (rawValue.length > 0) {
      data[key] = parseScalar(rawValue);
      index++;
      continue;
    }
    const block: string[] = [];
    let cursor = index + 1;
    let sawIndented = false;
    while (cursor < lines.length) {
      const entry = lines[cursor] ?? "";
      if (entry.trim().length === 0) {
        block.push(entry);
        cursor++;
        continue;
      }
      if (!/^\s/.test(entry) && !/^-\s+/.test(entry)) break;
      sawIndented = true;
      block.push(entry);
      cursor++;
    }
    if (!sawIndented) {
      data[key] = "";
      index = cursor;
      continue;
    }
    const nonEmpty = block.filter((entry) => entry.trim().length > 0);
    if (nonEmpty.length > 0 && nonEmpty.every((entry) => /^\s*-\s+/.test(entry))) {
      data[key] = nonEmpty.map((entry) => {
        const parsed = parseScalar(entry.replace(/^\s*-\s+/, ""));
        return Array.isArray(parsed) ? parsed.join(", ") : parsed;
      });
    } else {
      data[key] = parseNestedBlock(block);
    }
    index = cursor;
  }
  return data;
}

function splitFrontmatter(text: string): { data: Record<string, unknown>; body: string } {
  const clean = text.replace(/^\uFEFF/, "");
  const match = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(clean);
  if (!match) throw new Error("SKILL.md is missing YAML frontmatter.");
  return { data: parseYamlBlock(match[1] ?? ""), body: clean.slice(match[0].length) };
}

function quote(value: string): string {
  return JSON.stringify(value);
}

function inlineList(values: readonly string[]): string {
  return `[${values.map((value) => quote(value)).join(", ")}]`;
}

export class SkillRegistry {
  private readonly rootDir: string;
  private errors: SkillError[] = [];

  constructor(rootDir: string) {
    this.rootDir = rootDir;
  }

  async ensureRoot(): Promise<void> {
    await mkdir(this.rootDir, { recursive: true });
  }

  listErrors(): SkillError[] {
    return this.errors.map((error) => ({ ...error }));
  }

  async list(): Promise<SkillManifest[]> {
    await this.ensureRoot();
    this.errors = [];
    const entries = await readdir(this.rootDir, { withFileTypes: true });
    const skills: SkillManifest[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const dir = join(this.rootDir, entry.name);
      if (!ID_PATTERN.test(entry.name)) {
        this.errors.push({ path: dir, error: `Directory name "${entry.name}" is not a valid skill id.` });
        continue;
      }
      try {
        skills.push(await this.readManifest(entry.name));
      } catch (error) {
        this.errors.push({ path: join(dir, SKILL_FILE), error: error instanceof Error ? error.message : String(error) });
      }
    }
    return skills.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  }

  async get(id: string): Promise<SkillManifest | undefined> {
    const normalized = sanitizeId(id);
    try {
      return await this.readManifest(normalized);
    } catch (error) {
      if (isMissing(error)) return undefined;
      throw error;
    }
  }

  async read(id: string): Promise<string> {
    const normalized = sanitizeId(id);
    const entryPath = join(this.rootDir, normalized, SKILL_FILE);
    const text = await readFile(entryPath, "utf8");
    const { body } = splitFrontmatter(text);
    return `${body.replace(/^\r?\n/, "").trimEnd()}\n`;
  }

  async create(input: {
    id?: string;
    name: string;
    description: string;
    instructions: string;
    tags?: string[];
    allowedTools?: string[];
  }): Promise<SkillManifest> {
    const name = input.name.trim();
    const description = input.description.trim();
    const instructions = input.instructions.replace(/\r\n/g, "\n").trim();
    if (name.length === 0) throw new HttpError(400, "Skill name is empty.");
    if (description.length === 0) throw new HttpError(400, "Skill description is empty.");
    if (instructions.length === 0) throw new HttpError(400, "Skill instructions are empty.");

    const tags = [...new Set((input.tags ?? []).map((tag) => tag.trim()).filter((tag) => tag.length > 0))];
    const allowedTools = [...new Set((input.allowedTools ?? []).map((tool) => tool.trim()).filter((tool) => tool.length > 0))];

    let id: string;
    if (input.id !== undefined && input.id.trim().length > 0) {
      id = sanitizeId(input.id);
      if (await this.exists(id)) throw new SkillAlreadyExistsError(id);
    } else {
      const base = slugify(name) || `skill-${randomUUID().slice(0, 8)}`;
      id = base;
      if (await this.exists(id)) throw new SkillAlreadyExistsError(id);
    }

    const dir = join(this.rootDir, id);
    await mkdir(dir, { recursive: true });
    const lines = [
      "---",
      `name: ${quote(name)}`,
      `description: ${quote(description)}`,
      `tags: ${inlineList(tags)}`,
      `allowedTools: ${inlineList(allowedTools)}`,
      "---",
      "",
      instructions,
      "",
    ];
    await writeFile(join(dir, SKILL_FILE), lines.join("\n"), "utf8");
    return await this.readManifest(id);
  }

  async remove(id: string): Promise<boolean> {
    const normalized = sanitizeId(id);
    const dir = join(this.rootDir, normalized);
    try {
      await stat(join(dir, SKILL_FILE));
    } catch (error) {
      if (isMissing(error)) return false;
      throw error;
    }
    await rm(dir, { recursive: true, force: true });
    return true;
  }

  private async exists(id: string): Promise<boolean> {
    try {
      await stat(join(this.rootDir, id, SKILL_FILE));
      return true;
    } catch (error) {
      if (isMissing(error)) return false;
      throw error;
    }
  }

  private async readManifest(id: string): Promise<SkillManifest> {
    if (!ID_PATTERN.test(id)) throw new HttpError(400, `Invalid skill id "${id}".`);
    const dir = join(this.rootDir, id);
    const entryPath = join(dir, SKILL_FILE);
    const text = await readFile(entryPath, "utf8");
    const { data } = splitFrontmatter(text);

    const name = expectString(data, "name", MAX_NAME_LENGTH) ?? "";
    const description = expectString(data, "description", MAX_DESCRIPTION_LENGTH) ?? "";
    if (name.length === 0) throw new Error("SKILL.md frontmatter is missing a name.");
    if (description.length === 0) throw new Error("SKILL.md frontmatter is missing a description.");

    const version = expectString(data, "version", 40);
    const author = expectString(data, "author", 120);
    const tags = expectList(data, ["tags"], MAX_TAGS, MAX_TAG_LENGTH);
    const allowedTools = expectList(
      data,
      ["allowedTools", "allowed_tools", "allowed-tools"],
      MAX_ALLOWED_TOOLS,
      MAX_ID_LENGTH,
    );
    if (data.enabled !== undefined && typeof data.enabled !== "boolean") {
      const text = typeof data.enabled === "string" ? data.enabled.trim().toLowerCase() : "";
      if (text !== "true" && text !== "false") {
        throw new Error('SKILL.md frontmatter "enabled" must be true or false.');
      }
    }
    const info = await stat(entryPath);

    return {
      id,
      name,
      description,
      ...(version !== undefined && version.length > 0 ? { version } : {}),
      ...(author !== undefined && author.length > 0 ? { author } : {}),
      tags,
      allowedTools,
      entryPath,
      dir,
      enabled: booleanValue(data.enabled, true),
      updatedAt: Math.round(info.mtimeMs),
    };
  }
}
