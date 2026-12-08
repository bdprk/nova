export function configString(config: Record<string, unknown>, key: string): string | undefined {
  const value = config[key];
  if (typeof value !== "string") return undefined;
  const clean = value.trim();
  return clean.length > 0 ? clean : undefined;
}

export function requiredString(config: Record<string, unknown>, key: string, label: string): string {
  const value = configString(config, key);
  if (!value) throw new Error(`${label} is required`);
  return value;
}

export function configBoolean(config: Record<string, unknown>, key: string, fallback: boolean): boolean {
  const value = config[key];
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (normalized === "true") return true;
    if (normalized === "false") return false;
  }
  return fallback;
}

export function configNumber(config: Record<string, unknown>, key: string): number | undefined {
  const value = config[key];
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

export function parseCsv(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function suffixLength(parts: number, spaced: boolean): number {
  return `${spaced ? " " : ""}(${parts}/${parts})`.length;
}

function hardSlice(text: string, limit: number): { head: string; tail: string } {
  let cut = Math.min(limit, text.length);
  if (cut > 0) {
    const code = text.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff && cut < text.length) cut -= 1;
  }
  if (cut <= 0) cut = Math.min(1, text.length);
  return { head: text.slice(0, cut), tail: text.slice(cut) };
}

function splitAtBoundary(text: string, limit: number): { head: string; tail: string } {
  if (text.length <= limit) return { head: text, tail: "" };
  const window = text.slice(0, limit);
  for (const separator of ["\n\n", "\n", " "]) {
    const index = window.lastIndexOf(separator);
    if (index >= Math.max(1, Math.floor(limit * 0.4))) {
      return { head: text.slice(0, index), tail: text.slice(index + separator.length) };
    }
  }
  return hardSlice(text, limit);
}

function splitRaw(text: string, limit: number): string[] {
  const max = Math.max(1, limit);
  const parts: string[] = [];
  let remaining = text.trim();
  while (remaining.length > max) {
    const { head, tail } = splitAtBoundary(remaining, max);
    const cleanHead = head.trim();
    if (cleanHead.length > 0) parts.push(cleanHead);
    remaining = tail.trimStart();
  }
  if (remaining.length > 0) parts.push(remaining);
  return parts;
}

export function chunkText(text: string, limit: number): string[] {
  const clean = text.trim();
  if (!clean) return [];
  if (clean.length <= limit) return [clean];

  function stabilize(spaced: boolean): string[] {
    let parts = splitRaw(clean, Math.max(1, limit - suffixLength(1, spaced)));
    for (let attempt = 0; attempt < 32; attempt += 1) {
      const next = splitRaw(clean, Math.max(1, limit - suffixLength(parts.length, spaced)));
      if (next.length === parts.length) return next;
      parts = next;
    }
    return parts;
  }

  function render(parts: string[], spaced: boolean): string[] {
    return parts.map((part, index) => `${part}${spaced ? " " : ""}(${index + 1}/${parts.length})`);
  }

  let parts = stabilize(true);
  if (parts.length <= 1) return parts;
  let chunks = render(parts, true);
  if (chunks.some((chunk) => chunk.length > limit)) {
    parts = stabilize(false);
    chunks = render(parts, false);
  }
  return chunks;
}

export class DedupeCache {
  private readonly entries = new Map<string, number>();
  private lastSweep = 0;

  constructor(
    private readonly maxEntries = 1_000,
    private readonly ttlMs = 30 * 60 * 1_000,
  ) {}

  isDuplicate(key: string, now = Date.now()): boolean {
    this.sweep(now);
    const existing = this.entries.get(key);
    if (existing !== undefined && now - existing <= this.ttlMs) return true;
    if (existing !== undefined) this.entries.delete(key);
    this.entries.set(key, now);
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    return false;
  }

  private sweep(now: number): void {
    if (now - this.lastSweep < 60_000 && this.entries.size <= this.maxEntries) return;
    this.lastSweep = now;
    for (const [key, timestamp] of this.entries) {
      if (now - timestamp > this.ttlMs) this.entries.delete(key);
    }
  }
}

/**
 * Per-chat token bucket for inbound messages.
 *
 * A single chat can otherwise flood the agent and burn the model quota; the
 * burst allowance keeps normal conversation snappy while the refill rate caps a
 * sustained flood. Each chat has its own bucket, so one noisy group cannot mute
 * a quiet direct message.
 */
export class RateLimiter {
  private readonly buckets = new Map<string, { tokens: number; updatedAt: number }>();
  private lastSweep = 0;

  constructor(
    private readonly capacity = 6,
    private readonly refillPerMinute = 20,
    private readonly maxKeys = 2_000,
  ) {}

  /** Returns true when the message may proceed, false when it is throttled. */
  allow(key: string, now = Date.now()): boolean {
    this.sweep(now);
    const ratePerMs = this.refillPerMinute / 60_000;
    const bucket = this.buckets.get(key) ?? { tokens: this.capacity, updatedAt: now };
    const refilled = Math.min(this.capacity, bucket.tokens + (now - bucket.updatedAt) * ratePerMs);
    if (refilled < 1) {
      bucket.tokens = refilled;
      bucket.updatedAt = now;
      this.buckets.set(key, bucket);
      return false;
    }
    this.buckets.set(key, { tokens: refilled - 1, updatedAt: now });
    while (this.buckets.size > this.maxKeys) {
      const oldest = this.buckets.keys().next().value;
      if (oldest === undefined) break;
      this.buckets.delete(oldest);
    }
    return true;
  }

  private sweep(now: number): void {
    if (now - this.lastSweep < 60_000 && this.buckets.size <= this.maxKeys) return;
    this.lastSweep = now;
    // A bucket at full capacity carries no history worth keeping.
    for (const [key, bucket] of this.buckets) {
      if (now - bucket.updatedAt > 10 * 60_000) this.buckets.delete(key);
    }
  }
}
