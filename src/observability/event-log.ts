import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { join, resolve } from "node:path";

const DEFAULT_MAX_FILE_BYTES = 10 * 1024 * 1024;
const DEFAULT_MAX_FILES = 14;
const DEFAULT_READ_LIMIT = 100;
const EVENT_FILE_PATTERN = /^events-(\d{4}-\d{2}-\d{2})(?:\.(\d+))?\.jsonl$/;

type EventFile = {
  readonly name: string;
  readonly date: string;
  readonly index: number;
};

function dateStamp(date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function listEventFiles(dir: string): EventFile[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const files: EventFile[] = [];
  for (const name of names) {
    const match = EVENT_FILE_PATTERN.exec(name);
    if (match === null) continue;
    const fileDate = match[1];
    if (fileDate === undefined) continue;
    files.push({
      name,
      date: fileDate,
      index: match[2] === undefined ? 0 : Number(match[2]),
    });
  }
  return files;
}

function compareEventFiles(a: EventFile, b: EventFile): number {
  if (a.date !== b.date) return a.date < b.date ? 1 : -1;
  return a.index - b.index;
}

function positiveInteger(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return fallback;
  return Math.floor(value);
}

export class EventLog {
  private readonly dir: string;
  private readonly maxFileBytes: number;
  private readonly maxFiles: number;

  constructor(options: { dir: string; maxFileBytes?: number; maxFiles?: number }) {
    this.dir = resolve(options.dir);
    this.maxFileBytes = positiveInteger(options.maxFileBytes, DEFAULT_MAX_FILE_BYTES);
    this.maxFiles = positiveInteger(options.maxFiles, DEFAULT_MAX_FILES);
  }

  get path(): string {
    return join(this.dir, `events-${dateStamp()}.jsonl`);
  }

  log(event: string, fields?: Record<string, unknown>): void {
    try {
      mkdirSync(this.dir, { recursive: true });
      let line: string;
      try {
        line = `${JSON.stringify({ ts: new Date().toISOString(), event, fields: fields ?? {} })}\n`;
      } catch {
        line = `${JSON.stringify({
          ts: new Date().toISOString(),
          event,
          fields: { error: "fields could not be serialized" },
        })}\n`;
      }
      this.rotateIfNeeded(Buffer.byteLength(line, "utf8"));
      appendFileSync(this.path, line, "utf8");
      this.prune();
    } catch {
      // Logging must never break the caller.
    }
  }

  async readRecent(limit = DEFAULT_READ_LIMIT): Promise<Array<Record<string, unknown>>> {
    const requested = Number.isFinite(limit) ? Math.floor(limit) : DEFAULT_READ_LIMIT;
    const max = Math.max(0, requested);
    if (max === 0) return [];
    const records: Array<Record<string, unknown>> = [];
    const files = listEventFiles(this.dir).sort(compareEventFiles);
    for (const file of files) {
      let text: string;
      try {
        text = readFileSync(join(this.dir, file.name), "utf8");
      } catch {
        continue;
      }
      const lines = text.split(/\r?\n/);
      for (let index = lines.length - 1; index >= 0; index--) {
        const line = lines[index]?.trim() ?? "";
        if (line.length === 0) continue;
        try {
          const parsed = JSON.parse(line) as unknown;
          if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
            records.push(parsed as Record<string, unknown>);
            if (records.length >= max) return records;
          }
        } catch {
          // Tolerate a partially written or corrupted line.
        }
      }
    }
    return records;
  }

  private rotateIfNeeded(lineBytes: number): void {
    let size: number;
    try {
      size = statSync(this.path).size;
    } catch {
      return;
    }
    if (size === 0 || size + lineBytes <= this.maxFileBytes) return;

    const date = dateStamp();
    const files = listEventFiles(this.dir)
      .filter((file) => file.date === date)
      .sort((a, b) => b.index - a.index);
    for (const file of files) {
      const target = this.rotatedPath(date, file.index + 1);
      try {
        if (existsSync(target)) unlinkSync(target);
        renameSync(join(this.dir, file.name), target);
      } catch {
        // Keep logging even if a single rotation step fails.
      }
    }
  }

  private prune(): void {
    const files = listEventFiles(this.dir).sort(compareEventFiles);
    for (const file of files.slice(this.maxFiles)) {
      try {
        unlinkSync(join(this.dir, file.name));
      } catch {
        // Ignore files that disappear between listing and removal.
      }
    }
  }

  private rotatedPath(date: string, index: number): string {
    return join(this.dir, `events-${date}.${index}.jsonl`);
  }
}
