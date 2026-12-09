import { MEMORY_KINDS, normalizeScope, type MemoryItem, type MemoryKind, type MemoryScope, type MemorySource } from "./types.ts";
import { clampConfidence } from "./service.ts";

/**
 * The portable memory format: plain JSON a user can read, diff and back up.
 *
 * Import never trusts ids, counters or timestamps from the file — the caller
 * decides which ids are new — so a hand-edited or foreign export cannot
 * collide with, or silently overwrite, an existing memory.
 */
export const MEMORY_EXPORT_VERSION = 1;

export type MemoryExport = {
  version: typeof MEMORY_EXPORT_VERSION;
  exportedAt: string;
  count: number;
  items: MemoryItem[];
};

export type MemoryImportEntry = Omit<MemoryItem, "id" | "createdAt" | "updatedAt" | "useCount" | "revision" | "source"> & {
  source?: MemorySource;
};

export type MemoryImportResult = {
  imported: number;
  skipped: number;
  items: MemoryItem[];
  errors: string[];
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function textOf(value: unknown, limit: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const clean = value.trim().replace(/\s+/g, " ");
  if (clean.length === 0) return undefined;
  return clean.slice(0, limit);
}

function tagsOf(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const tags = value
    .filter((tag): tag is string => typeof tag === "string")
    .map((tag) => tag.trim())
    .filter(Boolean);
  // Deduplicate before the cap, so twelve distinct tags survive a repeated one.
  return [...new Set(tags)].slice(0, 12);
}

function kindOf(value: unknown): MemoryKind {
  return MEMORY_KINDS.includes(value as MemoryKind) ? (value as MemoryKind) : "fact";
}

function scopeOf(value: unknown): MemoryScope {
  // Imports from an older export say `global`; normalization maps it to account.
  return normalizeScope(value);
}

function sourceOf(value: unknown): MemorySource {
  return value === "agent" || value === "import" || value === "user" || value === "import-legacy" ? value : "import";
}

export function exportMemory(items: readonly MemoryItem[], now = new Date()): MemoryExport {
  return {
    version: MEMORY_EXPORT_VERSION,
    exportedAt: now.toISOString(),
    count: items.length,
    items: items.map((item) => ({
      ...item,
      tags: [...item.tags],
    })),
  };
}

/**
 * Parse an export file into import entries. Accepts either the wrapper this
 * module writes or a bare array, so a user can paste a hand-made list.
 */
export function parseMemoryExport(input: unknown): { entries: MemoryImportEntry[]; errors: string[] } {
  const errors: string[] = [];
  let raw: unknown = input;
  if (isRecord(input) && "items" in input) {
    const version = input.version;
    if (typeof version === "number" && version > MEMORY_EXPORT_VERSION) {
      errors.push(`Export version ${version} is newer than this build supports (${MEMORY_EXPORT_VERSION}).`);
      return { entries: [], errors };
    }
    raw = input.items;
  }
  if (!Array.isArray(raw)) {
    errors.push('Expected an object with an "items" array, or a bare array.');
    return { entries: [], errors };
  }
  if (raw.length > 5_000) {
    errors.push("At most 5,000 memories can be imported at once.");
    return { entries: [], errors };
  }

  const entries: MemoryImportEntry[] = [];
  raw.forEach((value, index) => {
    if (!isRecord(value)) {
      errors.push(`Item ${index + 1} is not an object.`);
      return;
    }
    const text = textOf(value.text, 4_000);
    if (text === undefined) {
      errors.push(`Item ${index + 1} has no text.`);
      return;
    }
    entries.push({
      text,
      kind: kindOf(value.kind),
      scope: scopeOf(value.scope),
      tags: tagsOf(value.tags),
      confidence: clampConfidence(typeof value.confidence === "number" ? value.confidence : 1),
      source: sourceOf(value.source),
    });
  });
  return { entries, errors };
}
