import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { ChannelId, ChannelTarget } from "./types.ts";

const MAX_RETRIES = 5;
const BASE_BACKOFF_MS = 2_000;
const MAX_OUTBOX_ITEMS = 200;

export type TextOutboxEntry = {
  readonly id: string;
  readonly channelId: ChannelId;
  readonly target: ChannelTarget;
  readonly text: string;
  readonly createdAt: number;
  attempts: number;
  nextRetryAt: number;
  lastError?: string;
  dead?: boolean;
};

type PersistedTextOutbox = {
  version: 1;
  items: TextOutboxEntry[];
};

export class TextOutboxStore {
  readonly filePath: string;
  private items: TextOutboxEntry[] = [];

  constructor(filePath: string) {
    this.filePath = filePath;
    this.load();
  }

  enqueue(channelId: ChannelId, target: ChannelTarget, text: string, now = Date.now()): TextOutboxEntry {
    const entry: TextOutboxEntry = {
      id: randomUUID(),
      channelId,
      target,
      text,
      createdAt: now,
      attempts: 0,
      nextRetryAt: now,
    };
    this.items.push(entry);
    if (this.items.length > MAX_OUTBOX_ITEMS) {
      this.items.splice(0, this.items.length - MAX_OUTBOX_ITEMS);
    }
    this.save();
    return entry;
  }

  markSent(id: string): void {
    const before = this.items.length;
    this.items = this.items.filter((item) => item.id !== id);
    if (this.items.length !== before) this.save();
  }

  markFailed(id: string, error: string, now = Date.now()): TextOutboxEntry | undefined {
    const item = this.items.find((entry) => entry.id === id);
    if (!item) return undefined;
    item.attempts += 1;
    item.lastError = error;
    if (item.attempts >= MAX_RETRIES) {
      item.dead = true;
    } else {
      item.nextRetryAt = now + BASE_BACKOFF_MS * Math.pow(2, item.attempts - 1);
    }
    this.save();
    return item;
  }

  due(channelId: ChannelId, now = Date.now()): TextOutboxEntry[] {
    return this.items.filter(
      (item) => item.channelId === channelId && !item.dead && item.nextRetryAt <= now,
    );
  }

  list(): readonly TextOutboxEntry[] {
    return this.items;
  }

  private load(): void {
    try {
      const raw = readFileSync(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<PersistedTextOutbox>;
      if (Array.isArray(parsed.items)) {
        this.items = parsed.items;
      }
    } catch {
      this.items = [];
    }
  }

  private save(): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    const payload: PersistedTextOutbox = { version: 1, items: this.items };
    writeFileSync(this.filePath, JSON.stringify(payload, null, 2), "utf8");
  }
}
