import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const SPILL_ID_RE = /^sp_[0-9a-f]{12}$/;
const MAX_SPILL_FILES = 200;
const DEFAULT_READ_LIMIT = 16_000;
const MAX_READ_LIMIT = 24_000;

export type SpillRecord = {
  readonly id: string;
  readonly tool: string;
  readonly totalChars: number;
};

export type SpillChunk = {
  readonly id: string;
  readonly text: string;
  readonly offset: number;
  readonly returnedChars: number;
  readonly totalChars: number;
  readonly hasMore: boolean;
  readonly nextOffset: number;
};

export class SpillStore {
  readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
  }

  put(tool: string, content: string): SpillRecord {
    mkdirSync(this.dir, { recursive: true });
    const id = `sp_${randomBytes(6).toString("hex")}`;
    writeFileSync(join(this.dir, `${id}.txt`), content, "utf8");
    this.prune();
    return { id, tool, totalChars: content.length };
  }

  read(id: string, offset = 0, limit = DEFAULT_READ_LIMIT): SpillChunk | undefined {
    if (!SPILL_ID_RE.test(id)) return undefined;
    const filePath = join(this.dir, `${id}.txt`);
    let content: string;
    try {
      content = readFileSync(filePath, "utf8");
    } catch {
      return undefined;
    }
    const safeOffset = Math.max(0, Math.min(Math.floor(offset), content.length));
    const safeLimit = Math.max(1, Math.min(Math.floor(limit), MAX_READ_LIMIT));
    const text = content.slice(safeOffset, safeOffset + safeLimit);
    const nextOffset = safeOffset + text.length;
    return {
      id,
      text,
      offset: safeOffset,
      returnedChars: text.length,
      totalChars: content.length,
      hasMore: nextOffset < content.length,
      nextOffset,
    };
  }

  private prune(): void {
    let entries: string[];
    try {
      entries = readdirSync(this.dir).filter((name) => name.endsWith(".txt"));
    } catch {
      return;
    }
    if (entries.length <= MAX_SPILL_FILES) return;
    const withMtime = entries
      .map((name) => {
        try {
          return { name, mtimeMs: statSync(join(this.dir, name)).mtimeMs };
        } catch {
          return { name, mtimeMs: 0 };
        }
      })
      .sort((a, b) => a.mtimeMs - b.mtimeMs);
    const removeCount = withMtime.length - MAX_SPILL_FILES;
    for (let i = 0; i < removeCount; i += 1) {
      const target = withMtime[i];
      if (!target) continue;
      try {
        unlinkSync(join(this.dir, target.name));
      } catch {
        // Best-effort cleanup of oldest spill files.
      }
    }
  }
}
