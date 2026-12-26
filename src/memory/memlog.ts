import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { promisify } from "node:util";
import type { MemoryItem } from "./types.ts";

const execFileAsync = promisify(execFile);

/**
 * The memlog long-term-memory backend.
 *
 * memlog (https://github.com/bdprk/memlog) is a local-first memory engine: an
 * append-only L2 event log, a rebuildable L1 BM25 index, and editable L0
 * profiles, shipped as a single binary with a CLI. Nova mirrors every accepted
 * memory into memlog as an event and lets memlog rank recall over the whole
 * history, while nova's own MemoryDoc stays the authoritative scoped ledger
 * (pending inbox, scope isolation, confidence, kinds). That split is deliberate:
 *
 *   - memlog owns search quality and durable history;
 *   - nova owns visibility and lifecycle, so a memlog outage degrades recall to
 *     the built-in ranker instead of leaking or losing memories;
 *   - every memlog call is best-effort: this module never throws into a caller,
 *     it resolves to `undefined`/`[]`/`false` and warns once.
 *
 * Security notes:
 *   - the binary is invoked with `execFile` and an argv array — never a shell —
 *     so memory text, queries and ids cannot become commands;
 *   - every argument is length-validated and ids are matched against a strict
 *     pattern before they reach the binary;
 *   - output is parsed defensively (unknown JSON shapes are skipped, never
 *     trusted) and capped, because memlog's stdout is untrusted input.
 */

export type MemlogBackendMode = "auto" | "memlog" | "builtin";

/** The roles memlog accepts; nova maps its kinds/sources onto them. */
export type MemlogRole = "user" | "assistant" | "tool" | "decision";

export type MemlogHit = {
  readonly eventId: string;
  readonly sessionId: string;
  /** Unix ms; 0 when memlog reported no usable timestamp. */
  readonly timestampMs: number;
  readonly score: number;
  readonly snippet: string;
  readonly stale: boolean;
};

export type MemlogConfig = {
  readonly backend: MemlogBackendMode;
  /**
   * Absolute path to the memlog binary. In "auto" mode the backend is only
   * enabled when this path exists — a missing binary must never spawn a doomed
   * process on every call, and "auto" must never silently probe the PATH.
   */
  readonly binary?: string;
  readonly dataDir: string;
  readonly timeoutMs?: number;
};

export type RunOutcome = {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  /** Spawn-level failure ("ENOENT", timeout, …) when the process could not run. */
  readonly error?: string;
};

export type MemlogRunner = (binary: string, args: readonly string[], timeoutMs: number) => Promise<RunOutcome>;

export const MEMLOG_MAX_QUERY_CHARS = 2_000;
export const MEMLOG_MAX_CONTENT_CHARS = 16_000;
export const MEMLOG_MAX_HITS = 50;
// memlog mints every event id as `evt_<millis>_<counter>`; the prefix is
// required so arbitrary stdout (a stray word, an error line) can never be
// mistaken for an id and echoed back into a later --event/--supersedes call.
const MEMLOG_ID_RE = /^evt_[A-Za-z0-9_.:-]{1,120}$/;

async function defaultRunner(binary: string, args: readonly string[], timeoutMs: number): Promise<RunOutcome> {
  try {
    const { stdout, stderr } = await execFileAsync(binary, [...args], {
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024,
    });
    return { code: 0, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") };
  } catch (error) {
    const err = error as {
      code?: unknown;
      killed?: boolean;
      stdout?: unknown;
      stderr?: unknown;
      message?: string;
    };
    const spawnError = typeof err.code === "string" ? err.code : err.killed ? "timeout" : undefined;
    const code = typeof err.code === "number" ? err.code : err.killed ? 124 : 1;
    return {
      code,
      stdout: String(err.stdout ?? ""),
      stderr: String(err.stderr ?? ""),
      ...(spawnError !== undefined ? { error: spawnError } : {}),
      ...(err.message !== undefined && spawnError === undefined ? { error: err.message } : {}),
    };
  }
}

/** memlog event ids are `evt_…` (millis + counter); nothing else passes. */
export function isValidMemlogEventId(value: unknown): value is string {
  return typeof value === "string" && MEMLOG_ID_RE.test(value);
}

/**
 * Parses `memlog search --json` output. Anything that is not the documented
 * array of hit objects is skipped entry by entry; a malformed document yields
 * an empty list, never an exception and never a partially trusted hit.
 */
export function parseMemlogSearchJson(stdout: string): MemlogHit[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const hits: MemlogHit[] = [];
  for (const entry of parsed) {
    if (entry === null || typeof entry !== "object") continue;
    const row = entry as Record<string, unknown>;
    const eventId = row.event_id;
    if (!isValidMemlogEventId(eventId)) continue;
    const timestamp = typeof row.timestamp === "number" && Number.isFinite(row.timestamp) ? row.timestamp : 0;
    const score = typeof row.score === "number" && Number.isFinite(row.score) ? row.score : 0;
    hits.push({
      eventId,
      sessionId: typeof row.session_id === "string" ? row.session_id : "",
      timestampMs: timestamp > 0 ? Math.floor(timestamp * 1000) : 0,
      score,
      snippet: typeof row.snippet === "string" ? row.snippet.slice(0, 4_000) : "",
      stale: row.stale === true,
    });
    if (hits.length >= MEMLOG_MAX_HITS) break;
  }
  return hits;
}

/** Maps a nova memory kind/source onto the memlog role used for ranking. */
export function memlogRoleFor(item: Pick<MemoryItem, "kind" | "source">): MemlogRole {
  if (item.kind === "decision") return "decision";
  return item.source === "user" ? "user" : "assistant";
}

/**
 * Maps nova confidence onto a memlog weight. memlog damps weights itself
 * (`1 + (w-1)/2`), so nova stays inside the documented 1.0–1.5 band: a
 * decision is 1.5, everything else scales linearly from confidence.
 */
export function memlogWeightFor(item: Pick<MemoryItem, "kind" | "confidence">): number {
  const confidence = Number.isFinite(item.confidence) ? Math.min(1, Math.max(0, item.confidence)) : 1;
  const weight = item.kind === "decision" ? 1.5 : 1 + 0.5 * confidence;
  return Math.round(Math.min(1.5, Math.max(1, weight)) * 1_000) / 1_000;
}

/** Keeps owner ids safe to embed in a memlog session name. */
export function sanitizeMemlogSegment(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9_.:-]/g, "_").slice(0, 96);
  return cleaned.length > 0 ? cleaned : "unknown";
}

/**
 * The memlog session namespace for one memory. Scope isolation is enforced by
 * nova at recall time (the authoritative store decides visibility); the session
 * name keeps memlog's own history browsable per owner and groups team-like
 * memories together.
 */
export function memlogSessionFor(item: Pick<MemoryItem, "scope" | "conversationId" | "botId" | "groupId">): string {
  switch (item.scope) {
    case "group":
      return item.groupId ? `nova-group-${sanitizeMemlogSegment(item.groupId)}` : "nova-account";
    case "bot":
      return item.botId ? `nova-bot-${sanitizeMemlogSegment(item.botId)}` : "nova-account";
    case "conversation":
      return item.conversationId ? `nova-conv-${sanitizeMemlogSegment(item.conversationId)}` : "nova-account";
    default:
      return "nova-account";
  }
}

export type MemlogStatus = {
  readonly mode: MemlogBackendMode;
  readonly enabled: boolean;
  readonly binary: string | undefined;
  readonly dataDir: string;
};

export class MemlogBackend {
  readonly mode: MemlogBackendMode;
  readonly binary: string | undefined;
  readonly dataDir: string;
  readonly timeoutMs: number;
  private readonly runner: MemlogRunner;
  private warned = false;

  constructor(config: MemlogConfig & { readonly runner?: MemlogRunner } = { backend: "builtin", dataDir: "" }) {
    this.mode = config.backend;
    this.binary = config.binary;
    this.dataDir = config.dataDir;
    const timeout = config.timeoutMs ?? 10_000;
    this.timeoutMs = Number.isFinite(timeout) ? Math.min(120_000, Math.max(1_000, Math.floor(timeout))) : 10_000;
    this.runner = config.runner ?? defaultRunner;
  }

  /**
   * Whether memlog may be used at all. "builtin" never; "memlog" always (an
   * operator who forced it gets warnings on failure, not silence); "auto" only
   * when the configured binary exists on disk.
   */
  get enabled(): boolean {
    if (this.mode === "builtin") return false;
    if (this.mode === "memlog") return true;
    return this.binary !== undefined && this.binary.length > 0 && existsSync(this.binary);
  }

  status(): MemlogStatus {
    return { mode: this.mode, enabled: this.enabled, binary: this.binary, dataDir: this.dataDir };
  }

  private fail(context: string, outcome: RunOutcome): undefined {
    if (!this.warned) {
      this.warned = true;
      const reason = outcome.error ?? outcome.stderr.trim().slice(0, 200) ?? `exit ${outcome.code}`;
      console.warn(`[nova] memlog backend failed (${context}): ${reason}; falling back to built-in memory ranking`);
    }
    return undefined;
  }

  private async run(context: string, args: readonly string[]): Promise<RunOutcome | undefined> {
    if (!this.enabled || this.dataDir.length === 0) return undefined;
    try {
      const outcome = await this.runner(this.binary ?? "memlog", args, this.timeoutMs);
      if (outcome.code !== 0) return this.fail(context, outcome);
      return outcome;
    } catch (error) {
      return this.fail(context, {
        code: 1,
        stdout: "",
        stderr: "",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * Appends one memory to memlog's L2 and returns its event id.
   *
   * `supersedes` demotes an earlier event instead of deleting it, which is
   * memlog's native answer to a corrected memory.
   */
  async record(input: {
    text: string;
    role?: MemlogRole;
    weight?: number;
    sessionId: string;
    supersedes?: string;
  }): Promise<string | undefined> {
    const text = input.text.trim();
    if (text.length === 0 || text.length > MEMLOG_MAX_CONTENT_CHARS) return undefined;
    const role = input.role ?? "assistant";
    if (role !== "user" && role !== "assistant" && role !== "tool" && role !== "decision") return undefined;
    const weight = Number.isFinite(input.weight ?? 1) ? Math.min(10, Math.max(0.1, input.weight ?? 1)) : 1;
    const sessionId = sanitizeMemlogSegment(input.sessionId);
    const args = [
      "record",
      "--data-dir",
      this.dataDir,
      "--content",
      text,
      "--role",
      role,
      "--weight",
      weight.toFixed(3),
      "--session",
      sessionId,
    ];
    if (input.supersedes !== undefined && isValidMemlogEventId(input.supersedes)) {
      args.push("--supersedes", input.supersedes);
    }
    const outcome = await this.run("record", args);
    if (outcome === undefined) return undefined;
    const eventId = outcome.stdout.split(/\r?\n/, 1)[0]?.trim() ?? "";
    return isValidMemlogEventId(eventId) ? eventId : undefined;
  }

  /** Ranked event ids for a query, best first. Empty on any failure. */
  async search(query: string, limit = 10): Promise<MemlogHit[]> {
    const text = query.trim().slice(0, MEMLOG_MAX_QUERY_CHARS);
    if (text.length === 0) return [];
    const capped = Math.min(MEMLOG_MAX_HITS, Math.max(1, Math.floor(limit) || 10));
    const outcome = await this.run("search", [
      "search",
      "--data-dir",
      this.dataDir,
      "--query",
      text,
      "--json",
      "--limit",
      String(capped),
    ]);
    if (outcome === undefined) return [];
    return parseMemlogSearchJson(outcome.stdout);
  }

  /**
   * Soft-deletes an event: memlog appends a retraction marker and the event
   * leaves recall, while the raw L2 history stays intact for audit.
   */
  async retract(eventId: string, reason = "removed from nova memory"): Promise<boolean> {
    if (!isValidMemlogEventId(eventId)) return false;
    const outcome = await this.run("retract", [
      "retract",
      "--data-dir",
      this.dataDir,
      "--event",
      eventId,
      "--reason",
      reason.slice(0, 500),
    ]);
    return outcome !== undefined;
  }

  /** Gated index maintenance; safe to call on every boot. */
  async sleepAuto(): Promise<boolean> {
    const outcome = await this.run("sleep", ["sleep", "--data-dir", this.dataDir, "--auto", "--json"]);
    return outcome !== undefined;
  }

  /** Structured health snapshot, for the status surface. */
  async health(): Promise<Record<string, unknown> | undefined> {
    const outcome = await this.run("status", ["status", "--data-dir", this.dataDir, "--json"]);
    if (outcome === undefined) return undefined;
    try {
      const parsed: unknown = JSON.parse(outcome.stdout);
      return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : undefined;
    } catch {
      return undefined;
    }
  }
}

/**
 * Runs `worker` over `items` with a small worker pool, in order of arrival and
 * never throwing: one failing memory must not stall the backlog. Used for the
 * startup mirror of memories written before the memlog backend existed.
 */
export async function memlogMapQueue<T>(
  items: readonly T[],
  worker: (item: T) => Promise<void>,
  concurrency = 4,
): Promise<void> {
  const queue = [...items];
  const size = Math.max(1, Math.min(8, Math.floor(concurrency) || 1));
  const runners: Array<Promise<void>> = [];
  for (let index = 0; index < size; index += 1) {
    runners.push(
      (async () => {
        while (queue.length > 0) {
          const next = queue.shift();
          if (next === undefined) break;
          try {
            await worker(next);
          } catch {
            // Best-effort mirror: the next boot retries whatever is still unmapped.
          }
        }
      })(),
    );
  }
  await Promise.all(runners);
}