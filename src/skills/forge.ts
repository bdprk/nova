import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { SkillRegistry } from "./registry.ts";
import { NotFoundError } from "../errors.ts";
import { HttpError } from "../http.ts";

export type SkillDraftStatus = "pending" | "approved" | "discarded";

export type SkillDraftSource = {
  kind: "conversation" | "manual" | "agent";
  conversationId?: string;
  entryIds?: number[];
};

/** A draft was already approved or discarded; the API maps this to 409. */
export class DraftStateError extends Error {
  constructor(id: string, status: string) {
    super(`Draft ${id} is already ${status}.`);
    this.name = "DraftStateError";
  }
}

export type SkillDraft = {
  id: string;
  name: string;
  description: string;
  instructions: string;
  tags: string[];
  allowedTools: string[];
  status: SkillDraftStatus;
  source: SkillDraftSource;
  rationale?: string;
  createdAt: number;
  updatedAt: number;
  approvedSkillId?: string;
};

export type CreateDraftInput = {
  id?: string;
  name: string;
  description: string;
  instructions: string;
  tags?: readonly string[];
  allowedTools?: readonly string[];
  source?: SkillDraftSource;
  rationale?: string;
};

export type TranscriptDraftInput = {
  title: string;
  userMessages: readonly string[];
  assistantMessages?: readonly string[];
  toolNames: readonly string[];
  conversationId?: string;
  entryIds?: readonly number[];
  rationale?: string;
};

const SKILL_FILE = "SKILL.md";
const DRAFT_FILE = "draft.json";
const MAX_ID_LENGTH = 64;
const MAX_NAME_LENGTH = 120;
const MAX_DESCRIPTION_LENGTH = 1_000;
const MAX_INSTRUCTIONS_LENGTH = 100_000;
const ID_PATTERN = /^[a-z0-9_-]{1,64}$/;
const STATUSES: readonly SkillDraftStatus[] = ["pending", "approved", "discarded"];
const SOURCE_KINDS: readonly SkillDraftSource["kind"][] = ["conversation", "manual", "agent"];

function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT";
}

function quote(value: string): string {
  return JSON.stringify(value);
}

function inlineList(values: readonly string[]): string {
  return `[${values.map((value) => quote(value)).join(", ")}]`;
}

function slugify(input: string): string {
  return input
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/[^a-z0-9]+$/, "")
    .slice(0, MAX_ID_LENGTH);
}

function validateId(input: string): string {
  const raw = input.trim();
  if (raw.length === 0) throw new HttpError(400, "Draft id is empty.");
  if (raw.includes("/") || raw.includes("\\") || raw.includes("..") || raw.includes("\0")) {
    throw new HttpError(400, `Invalid draft id "${input}": path separators and ".." are not allowed.`);
  }
  const id = slugify(raw);
  if (!ID_PATTERN.test(id)) {
    throw new HttpError(400, `Invalid draft id "${input}". Use letters, digits, "_" and "-" (maximum 64 characters).`);
  }
  return id;
}

function trimList(values: readonly string[]): string[] {
  return [
    ...new Set(
      values
        .map((value) => value.trim())
        .filter((value) => value.length > 0),
    ),
  ];
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isSource(value: unknown): value is SkillDraftSource {
  if (typeof value !== "object" || value === null) return false;
  const source = value as Record<string, unknown>;
  if (typeof source.kind !== "string" || !SOURCE_KINDS.includes(source.kind as SkillDraftSource["kind"])) {
    return false;
  }
  if (source.conversationId !== undefined && typeof source.conversationId !== "string") return false;
  if (source.entryIds !== undefined) {
    if (!Array.isArray(source.entryIds) || !source.entryIds.every((entry) => typeof entry === "number")) {
      return false;
    }
  }
  return true;
}

function parseDraft(id: string, text: string): SkillDraft {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new HttpError(400, `Draft ${id} metadata is not valid JSON.`);
  }
  if (typeof data !== "object" || data === null) throw new HttpError(400, `Draft ${id} metadata is malformed.`);
  const record = data as Record<string, unknown>;
  if (typeof record.name !== "string" || record.name.trim().length === 0) {
    throw new HttpError(400, `Draft ${id} metadata is missing a name.`);
  }
  if (typeof record.description !== "string" || record.description.trim().length === 0) {
    throw new HttpError(400, `Draft ${id} metadata is missing a description.`);
  }
  if (typeof record.instructions !== "string" || record.instructions.trim().length === 0) {
    throw new HttpError(400, `Draft ${id} metadata is missing instructions.`);
  }
  if (typeof record.status !== "string" || !STATUSES.includes(record.status as SkillDraftStatus)) {
    throw new HttpError(400, `Draft ${id} metadata has an invalid status.`);
  }
  if (!isSource(record.source)) throw new HttpError(400, `Draft ${id} metadata has an invalid source.`);
  if (typeof record.createdAt !== "number" || typeof record.updatedAt !== "number") {
    throw new HttpError(400, `Draft ${id} metadata is missing timestamps.`);
  }
  if (record.tags !== undefined && !isStringArray(record.tags)) {
    throw new HttpError(400, `Draft ${id} metadata has invalid tags.`);
  }
  if (record.allowedTools !== undefined && !isStringArray(record.allowedTools)) {
    throw new HttpError(400, `Draft ${id} metadata has invalid allowedTools.`);
  }
  if (record.rationale !== undefined && typeof record.rationale !== "string") {
    throw new HttpError(400, `Draft ${id} metadata has an invalid rationale.`);
  }
  if (record.approvedSkillId !== undefined && typeof record.approvedSkillId !== "string") {
    throw new HttpError(400, `Draft ${id} metadata has an invalid approvedSkillId.`);
  }
  return {
    id,
    name: record.name.trim(),
    description: record.description.trim(),
    instructions: record.instructions,
    tags: trimList(record.tags ?? []),
    allowedTools: trimList(record.allowedTools ?? []),
    status: record.status as SkillDraftStatus,
    source: record.source,
    ...(typeof record.rationale === "string" ? { rationale: record.rationale } : {}),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    ...(typeof record.approvedSkillId === "string" ? { approvedSkillId: record.approvedSkillId } : {}),
  };
}

function cap(text: string, limit: number): string {
  return text.length > limit ? text.slice(0, limit) : text;
}

/**
 * Skill names double as display labels in a list, so keep them short: cut at
 * the first sentence boundary and cap the word count for prose-like titles.
 */
function shortLabel(text: string): string {
  const firstSentence = text.split(/[。！？!?\n]/)[0]?.trim() ?? "";
  const base = firstSentence.length > 0 ? firstSentence : text;
  const words = base.split(/\s+/).filter(Boolean);
  const label = words.length > 8 ? words.slice(0, 8).join(" ") : base;
  return cap(label, 48);
}

function dedupe(values: readonly string[]): string[] {
  return [...new Set(values)];
}

function withSuffix(base: string, attempt: number): string {
  if (attempt <= 1) return base;
  const suffix = `-${attempt}`;
  return `${base.slice(0, Math.max(0, MAX_ID_LENGTH - suffix.length))}${suffix}`;
}

export class SkillForge {
  private readonly rootDir: string;
  private readonly registry: SkillRegistry;

  constructor(rootDir: string, registry: SkillRegistry) {
    this.rootDir = rootDir;
    this.registry = registry;
  }

  async ensureRoot(): Promise<void> {
    await mkdir(this.rootDir, { recursive: true });
  }

  async list(): Promise<SkillDraft[]> {
    let entries;
    try {
      entries = await readdir(this.rootDir, { withFileTypes: true });
    } catch (error) {
      if (isMissing(error)) return [];
      throw error;
    }
    const drafts: SkillDraft[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (!ID_PATTERN.test(entry.name)) continue;
      try {
        const text = await readFile(join(this.rootDir, entry.name, DRAFT_FILE), "utf8");
        drafts.push(parseDraft(entry.name, text));
      } catch {
        continue;
      }
    }
    return drafts.sort((a, b) => {
      const aPending = a.status === "pending" ? 0 : 1;
      const bPending = b.status === "pending" ? 0 : 1;
      if (aPending !== bPending) return aPending - bPending;
      if (a.createdAt !== b.createdAt) return b.createdAt - a.createdAt;
      return a.id.localeCompare(b.id);
    });
  }

  async get(id: string): Promise<SkillDraft | undefined> {
    const draftId = validateId(id);
    try {
      const text = await readFile(join(this.rootDir, draftId, DRAFT_FILE), "utf8");
      return parseDraft(draftId, text);
    } catch (error) {
      if (isMissing(error)) return undefined;
      throw error;
    }
  }

  async create(input: CreateDraftInput, now: number = Date.now()): Promise<SkillDraft> {
    const name = input.name.trim();
    const description = input.description.trim();
    const instructions = input.instructions.replace(/\r\n/g, "\n").trim();
    if (name.length === 0) throw new HttpError(400, "Draft name is empty.");
    if (name.length > MAX_NAME_LENGTH) {
      throw new Error(`Draft name is too long (maximum ${MAX_NAME_LENGTH} characters).`);
    }
    if (description.length === 0) throw new HttpError(400, "Draft description is empty.");
    if (description.length > MAX_DESCRIPTION_LENGTH) {
      throw new Error(`Draft description is too long (maximum ${MAX_DESCRIPTION_LENGTH} characters).`);
    }
    if (instructions.length === 0) throw new HttpError(400, "Draft instructions are empty.");
    if (instructions.length > MAX_INSTRUCTIONS_LENGTH) {
      throw new Error(`Draft instructions are too long (maximum ${MAX_INSTRUCTIONS_LENGTH} characters).`);
    }

    const generated = slugify(name);
    const base =
      input.id !== undefined && input.id.trim().length > 0
        ? validateId(input.id)
        : generated.length > 0
          ? generated
          : "draft";
    const id = await this.availableId(base);
    const source: SkillDraftSource = input.source !== undefined ? { ...input.source } : { kind: "manual" };
    const draft: SkillDraft = {
      id,
      name,
      description,
      instructions,
      tags: trimList(input.tags ?? []),
      allowedTools: trimList(input.allowedTools ?? []),
      status: "pending",
      source,
      ...(input.rationale !== undefined && input.rationale.trim().length > 0
        ? { rationale: input.rationale.trim() }
        : {}),
      createdAt: now,
      updatedAt: now,
    };
    await this.writeDraft(draft);
    return draft;
  }

  async approve(id: string, now: number = Date.now()): Promise<SkillDraft> {
    const draftId = validateId(id);
    const draft = await this.get(draftId);
    if (draft === undefined) throw new NotFoundError(`Draft ${draftId} was not found.`);
    if (draft.status !== "pending") throw new DraftStateError(draftId, draft.status);

    const approvedSkillId = await this.createApprovedSkill(draft);
    const updated: SkillDraft = {
      ...draft,
      status: "approved",
      approvedSkillId,
      updatedAt: now,
    };
    await this.writeDraft(updated);
    return updated;
  }

  async discard(id: string, now: number = Date.now()): Promise<SkillDraft> {
    const draftId = validateId(id);
    const draft = await this.get(draftId);
    if (draft === undefined) throw new NotFoundError(`Draft ${draftId} was not found.`);
    if (draft.status !== "pending") throw new DraftStateError(draftId, draft.status);
    const updated: SkillDraft = { ...draft, status: "discarded", updatedAt: now };
    await this.writeDraft(updated);
    return updated;
  }

  async remove(id: string): Promise<boolean> {
    const draftId = validateId(id);
    const dir = join(this.rootDir, draftId);
    try {
      await stat(dir);
    } catch (error) {
      if (isMissing(error)) return false;
      throw error;
    }
    await rm(dir, { recursive: true, force: true });
    return true;
  }

  private async availableId(base: string): Promise<string> {
    for (let attempt = 1; attempt <= 10_000; attempt++) {
      const candidate = withSuffix(base, attempt);
      try {
        await stat(join(this.rootDir, candidate));
        continue;
      } catch (error) {
        if (isMissing(error)) return candidate;
        throw error;
      }
    }
    throw new HttpError(400, `Could not find an available draft id for "${base}".`);
  }

  private async createApprovedSkill(draft: SkillDraft): Promise<string> {
    const base = draft.id;
    for (let attempt = 1; attempt <= 10_000; attempt++) {
      const candidate = withSuffix(base, attempt);
      if ((await this.registry.get(candidate)) !== undefined) continue;
      try {
        await this.registry.create({
          id: candidate,
          name: draft.name,
          description: draft.description,
          instructions: draft.instructions,
          tags: draft.tags,
          allowedTools: draft.allowedTools,
        });
        return candidate;
      } catch (error) {
        if ((await this.registry.get(candidate)) !== undefined) continue;
        throw error;
      }
    }
    throw new HttpError(400, `Could not find an available skill id for draft "${draft.id}".`);
  }

  private async writeDraft(draft: SkillDraft): Promise<void> {
    const dir = join(this.rootDir, draft.id);
    await mkdir(dir, { recursive: true });
    const frontmatter = [
      "---",
      `name: ${quote(draft.name)}`,
      `description: ${quote(draft.description)}`,
      `tags: ${inlineList(draft.tags)}`,
      `allowedTools: ${inlineList(draft.allowedTools)}`,
      "---",
      "",
      draft.instructions,
      "",
    ].join("\n");
    await writeFile(join(dir, SKILL_FILE), frontmatter, "utf8");
    await writeFile(join(dir, DRAFT_FILE), `${JSON.stringify(draft, null, 2)}\n`, "utf8");
  }
}

export function draftFromTranscript(
  input: TranscriptDraftInput,
  options: { id: string; now: number },
): CreateDraftInput {
  const rawTitle = input.title.trim();
  const name = rawTitle.length > 0 ? shortLabel(rawTitle) : "untitled-procedure";
  const userMessages = input.userMessages.map((message) => message.trim()).filter((message) => message.length > 0);
  const distinctRequests = dedupe(userMessages);
  const tools = dedupe(input.toolNames.map((tool) => tool.trim()).filter((tool) => tool.length > 0));
  const allowedTools = tools.slice(0, 20);

  const sections: string[] = [`# ${name}`];
  if (userMessages.length > 0) {
    sections.push(`## When to use\n\nUse this skill when the user asks: "${cap(userMessages[0] ?? "", 300)}".`);
  }

  const steps: string[] = [];
  for (const request of distinctRequests.slice(0, 8)) {
    steps.push(`${steps.length + 1}. ${cap(request, 200)}`);
  }
  if (tools.length > 0) {
    steps.push(`${steps.length + 1}. Use the tools: ${tools.join(", ")}.`);
  }
  if (steps.length > 0) sections.push(`## Steps\n\n${steps.join("\n")}`);

  sections.push("## Verify\n\nConfirm the result matches the original request before reporting back.");
  if (userMessages.length > 0 || input.toolNames.length > 0) {
    sections.push(
      `## Source\n\nDerived from ${userMessages.length} user message(s) and ${input.toolNames.length} tool call(s) in a completed conversation.`,
    );
  }

  const titleWords = dedupe(
    rawTitle
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((word) => word.length > 0 && word !== "forged"),
  ).slice(0, 3);

  const source: SkillDraftSource = { kind: "conversation" };
  if (input.conversationId !== undefined) source.conversationId = input.conversationId;
  if (input.entryIds !== undefined) source.entryIds = [...input.entryIds];

  return {
    id: options.id,
    name,
    description: cap(`Procedure distilled from a completed conversation: ${name}.`, MAX_DESCRIPTION_LENGTH),
    instructions: `${sections.join("\n\n")}\n`,
    tags: ["forged", ...titleWords],
    allowedTools,
    source,
    ...(input.rationale !== undefined && input.rationale.trim().length > 0
      ? { rationale: input.rationale.trim() }
      : {}),
  };
}
