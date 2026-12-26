import { existsSync, readFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { readRuntimeSettings } from "./runtime/settings.ts";
import type { MemoryRerankMode } from "./memory/search.ts";
import type { MemoryRankingMode } from "./memory/types.ts";
import type { MemlogBackendMode } from "./memory/memlog.ts";

export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
export type SandboxMode = "none" | "local" | "docker" | "microsandbox" | "opensandbox";
export type SandboxNetworkMode = "deny" | "allow";
export type MemoryVectorMode = "off" | "lexical" | "remote";

export type NovaConfig = {
  readonly host: string;
  readonly port: number;
  readonly dataDir: string;
  readonly workspaceDir: string;
  readonly providerId?: string;
  readonly modelId?: string;
  readonly baseUrl?: string;
  readonly apiKey?: string;
  /** Override the wire dialect inferred from the provider family. */
  readonly modelWire?: "openai" | "anthropic" | "google";
  readonly thinkingLevel: ThinkingLevel;
  readonly displayName: string;
  readonly persona?: string;
  readonly allowPrivateFetch: boolean;
  readonly piAgentDir: string;
  readonly sandbox: SandboxMode;
  readonly sandboxImage: string;
  readonly sandboxNetwork: SandboxNetworkMode;
  readonly sandboxTimeoutSeconds: number;
  readonly sandboxServer?: string;
  readonly sandboxApiKey?: string;
  readonly memoryVectors: MemoryVectorMode;
  readonly memoryRanking: MemoryRankingMode;
  readonly memoryRerank: MemoryRerankMode;
  /** Which engine ranks long-term recall: memlog's index, built-in, or auto. Default "auto". */
  readonly memoryBackend?: MemlogBackendMode;
  /** Path to the memlog binary; required for "auto" and "memlog" modes. */
  readonly memlogBinary?: string;
  /** memlog data directory; defaults to <dataDir>/memlog. */
  readonly memlogDataDir?: string;
  /** Per-call timeout for memlog CLI invocations; default 10s. */
  readonly memlogTimeoutMs?: number;
  readonly embeddingBaseUrl?: string;
  readonly embeddingApiKey?: string;
  readonly embeddingModel?: string;
  readonly embeddingDim: number;
  readonly rerankBaseUrl?: string;
  readonly rerankApiKey?: string;
  readonly rerankModel?: string;
  readonly rerankTimeoutMs: number;
  readonly rerankCandidates: number;
  readonly channelAutoStart: boolean;
  readonly logEvents: boolean;
  readonly trustProxy: boolean;
  /** How often the shard scheduler looks for due reminders and routines. */
  readonly schedulerIntervalMs: number;
  /**
   * How long a channel turn may wait for the agent before giving up. A tool
   * call that needs an approval can legitimately take much longer than the
   * web UI's default, and replying "it failed" while the task is still running
   * is worse than staying quiet.
   */
  readonly channelAskTimeoutMs: number;
  /** Whether the heartbeat runs at all. */
  readonly heartbeatEnabled: boolean;
  /** Epoch ms between heartbeat checks. */
  readonly heartbeatIntervalMs: number;
  /** Local hour the owner is asleep, inclusive start. */
  readonly quietHoursStart: number;
  /** Local hour the owner is awake, exclusive end. */
  readonly quietHoursEnd: number;
  /** Daily budget in USD; the heartbeat stops once today's spend exceeds it. */
  readonly heartbeatDailyBudgetUsd: number;
  /** Confidence at or above which an agent memory proposal is auto-accepted; 0 disables. */
  readonly memoryAutoAcceptConfidence: number;
  /** Optional metadata-only feedback sink. Unset disables export. */
  readonly feedbackExportUrl?: string;
  readonly feedbackExportToken?: string;
  readonly feedbackExportTimeoutMs: number;
};

type FileConfig = {
  host?: string;
  port?: number;
  dataDir?: string;
  workspaceDir?: string;
  provider?: string;
  model?: string;
  baseUrl?: string;
  apiKey?: string;
  modelWire?: "openai" | "anthropic" | "google";
  thinking?: ThinkingLevel;
  displayName?: string;
  persona?: string;
  allowPrivateFetch?: boolean;
  sandbox?: SandboxMode;
  sandboxImage?: string;
  sandboxNetwork?: SandboxNetworkMode;
  sandboxTimeoutSeconds?: number;
  sandboxServer?: string;
  sandboxApiKey?: string;
  memoryVectors?: MemoryVectorMode;
  memoryRanking?: MemoryRankingMode;
  memoryRerank?: MemoryRerankMode;
  memoryBackend?: MemlogBackendMode;
  memlogBinary?: string;
  memlogDataDir?: string;
  memlogTimeoutMs?: number;
  embeddingBaseUrl?: string;
  embeddingApiKey?: string;
  embeddingModel?: string;
  embeddingDim?: number;
  rerankBaseUrl?: string;
  rerankApiKey?: string;
  rerankModel?: string;
  rerankTimeoutMs?: number;
  rerankCandidates?: number;
  channelAutoStart?: boolean;
  logEvents?: boolean;
  trustProxy?: boolean;
  schedulerIntervalMs?: number;
  channelAskTimeoutMs?: number;
  heartbeatEnabled?: boolean;
  heartbeatIntervalMs?: number;
  quietHoursStart?: number;
  quietHoursEnd?: number;
  heartbeatDailyBudgetUsd?: number;
  memoryAutoAcceptConfidence?: number;
  feedbackExportUrl?: string;
  feedbackExportToken?: string;
  feedbackExportTimeoutMs?: number;
};

const THINKING_LEVELS: readonly ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const SANDBOX_MODES: readonly SandboxMode[] = ["none", "local", "docker", "microsandbox", "opensandbox"];

export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return normalized === "127.0.0.1" || normalized === "localhost" || normalized === "::1";
}

export function assertSafeSandboxConfig(
  host: string,
  sandbox: SandboxMode,
  allowLocal = process.env.NOVA_ALLOW_LOCAL === "1",
): void {
  if (sandbox === "local" && !allowLocal) {
    throw new Error(
      `Refusing to start with NOVA_SANDBOX=local (host "${host}"). ` +
        `Local mode executes commands directly on the host without isolation (unsafe behind a reverse proxy or on multi-user servers). ` +
        `Use NOVA_SANDBOX=docker (recommended) or NOVA_SANDBOX=none, or explicitly set NOVA_ALLOW_LOCAL=1 if you accept host-level command execution.`,
    );
  }
}
const SANDBOX_NETWORK_MODES: readonly SandboxNetworkMode[] = ["deny", "allow"];
const MEMORY_VECTOR_MODES: readonly MemoryVectorMode[] = ["off", "lexical", "remote"];
const MEMORY_RANKING_MODES: readonly MemoryRankingMode[] = ["tiered", "rrf"];
const MEMORY_RERANK_MODES: readonly MemoryRerankMode[] = ["off", "remote"];
const MEMORY_BACKEND_MODES: readonly MemlogBackendMode[] = ["auto", "memlog", "builtin"];

function parseEnvFile(path: string): Record<string, string> {
  const values: Record<string, string> = {};
  if (!existsSync(path)) return values;
  const text = readFileSync(path, "utf8");
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    values[key] = value;
  }
  return values;
}

/** Minimal .env loader: never overrides variables already present in the environment. */
function loadDotEnv(path: string): void {
  for (const [key, value] of Object.entries(parseEnvFile(path))) {
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

function readFileConfig(path: string): FileConfig {
  if (!existsSync(path)) return {};
  const parsed = JSON.parse(readFileSync(path, "utf8")) as FileConfig;
  return parsed;
}

function modelWire(value: string | undefined): "openai" | "anthropic" | "google" | undefined {
  return value === "openai" || value === "anthropic" || value === "google" ? value : undefined;
}

function thinkingLevel(value: string | undefined, fallback: ThinkingLevel): ThinkingLevel {
  return value !== undefined && (THINKING_LEVELS as readonly string[]).includes(value) ? (value as ThinkingLevel) : fallback;
}

function sandboxMode(value: string | undefined, fallback: SandboxMode): SandboxMode {
  return value !== undefined && (SANDBOX_MODES as readonly string[]).includes(value) ? (value as SandboxMode) : fallback;
}

function sandboxNetworkMode(
  value: string | undefined,
  fallback: SandboxNetworkMode,
): SandboxNetworkMode {
  return value !== undefined && (SANDBOX_NETWORK_MODES as readonly string[]).includes(value)
    ? (value as SandboxNetworkMode)
    : fallback;
}

function memoryVectorMode(value: string | undefined, fallback: MemoryVectorMode): MemoryVectorMode {
  return value !== undefined && (MEMORY_VECTOR_MODES as readonly string[]).includes(value)
    ? (value as MemoryVectorMode)
    : fallback;
}

function memoryRankingMode(value: string | undefined, fallback: MemoryRankingMode): MemoryRankingMode {
  return value !== undefined && (MEMORY_RANKING_MODES as readonly string[]).includes(value)
    ? (value as MemoryRankingMode)
    : fallback;
}

function memoryRerankMode(value: string | undefined, fallback: MemoryRerankMode): MemoryRerankMode {
  return value !== undefined && (MEMORY_RERANK_MODES as readonly string[]).includes(value)
    ? (value as MemoryRerankMode)
    : fallback;
}

function memoryBackendMode(value: string | undefined, fallback: MemlogBackendMode): MemlogBackendMode {
  return value !== undefined && (MEMORY_BACKEND_MODES as readonly string[]).includes(value)
    ? (value as MemlogBackendMode)
    : fallback;
}

function boundedInteger(value: string | number | undefined, fallback: number, min: number, max: number): number {
  const parsed = Number(value ?? fallback);
  return Number.isInteger(parsed) && parsed >= min && parsed <= max ? parsed : fallback;
}

function embeddingDim(value: string | number | undefined, fallback: number): number {
  const parsed = Number(value ?? fallback);
  return Number.isInteger(parsed) && parsed >= 64 && parsed <= 4_096 ? parsed : fallback;
}

function positiveSeconds(value: string | number | undefined, fallback: number): number {
  const parsed = Number(value ?? fallback);
  return Number.isFinite(parsed) && parsed >= 1 && parsed <= 3_600 ? Math.floor(parsed) : fallback;
}

function positiveMilliseconds(value: string | number | undefined, fallback: number): number {
  const parsed = Number(value ?? fallback);
  // A one-second floor: an interval of 0 would turn the scheduler into a spin
  // loop, and no real configuration wants a check faster than once a second.
  return Number.isFinite(parsed) && parsed >= 1_000 && parsed <= 3_600_000 ? Math.floor(parsed) : fallback;
}

function positiveInteger(value: string | number | undefined, fallback: number): number {
  const parsed = Number(value ?? fallback);
  return Number.isInteger(parsed) && parsed >= 0 && parsed <= 24 ? parsed : fallback;
}

function positiveNumber(value: string | number | undefined, fallback: number): number {
  const parsed = Number(value ?? fallback);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function resolvePath(input: string | undefined, fallback: string, cwd: string): string {
  const value = input ?? fallback;
  return isAbsolute(value) ? value : resolve(cwd, value);
}

/**
 * Model settings the admin saved in the browser, read straight out of
 * `auth.sqlite` without opening the rest of the identity store.
 *
 * `loadConfig` runs before the auth store exists, and the registry calls it
 * again for every shard, so this has to be a small read-only lookup.
 */
function storedModelConfig(dataDir: string): {
  provider?: string;
  model?: string;
  baseUrl?: string;
  apiKey?: string;
  wire?: "openai" | "anthropic" | "google";
} {
  const path = join(dataDir, "auth.sqlite");
  if (!existsSync(path)) return {};
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    const rows = db.prepare("SELECT key, value FROM settings WHERE key LIKE 'model.%'").all() as Array<{
      key: string;
      value: string;
    }>;
    const map = new Map(rows.map((row) => [String(row.key), String(row.value)]));
    return {
      provider: map.get("model.provider"),
      model: map.get("model.model"),
      baseUrl: map.get("model.baseUrl"),
      apiKey: map.get("model.apiKey"),
      wire: modelWire(map.get("model.wire")),
    };
  } catch {
    // A locked or missing table just means "not configured yet".
    return {};
  } finally {
    db?.close();
  }
}

export function loadConfig(cwd = process.cwd()): NovaConfig {
  // Shell environment wins over everything. The user config written by the
  // Magpie agent plugin wins over a project .env, so picking a model in
  // Magpie changes the default the app starts with.
  const shellKeys = new Set(Object.keys(process.env));
  loadDotEnv(join(cwd, ".env"));
  const userConfig = parseEnvFile(join(homedir(), ".nova", "config.env"));
  for (const [key, value] of Object.entries(userConfig)) {
    if (!shellKeys.has(key)) process.env[key] = value;
  }
  const file = readFileConfig(join(cwd, "nova.config.json"));

  const host = process.env.NOVA_HOST ?? file.host ?? "127.0.0.1";
  const portRaw = Number(process.env.NOVA_PORT ?? file.port ?? 4317);
  const port = Number.isInteger(portRaw) && portRaw > 0 && portRaw < 65_536 ? portRaw : 4317;
  // The operator's runtime choice is a deliberate move, not a default: it wins
  // over the environment so a desktop launcher's bootstrap paths cannot
  // overwrite the folder the person picked in Settings.
  const runtime = readRuntimeSettings();
  const dataDir = resolvePath(runtime.dataDir ?? process.env.NOVA_DATA_DIR ?? file.dataDir, "data", cwd);
  const workspaceDir = resolvePath(
    runtime.workspaceDir ?? process.env.NOVA_WORKSPACE ?? file.workspaceDir,
    join(dataDir, "workspace"),
    cwd,
  );
  const piAgentDir = process.env.PI_AGENT_DIR ?? join(homedir(), ".pi", "agent");
  const stored = storedModelConfig(dataDir);

  const config: NovaConfig = {
    host,
    port,
    dataDir,
    workspaceDir,
    providerId: process.env.NOVA_PROVIDER ?? file.provider ?? stored.provider,
    modelId: process.env.NOVA_MODEL ?? file.model ?? stored.model,
    baseUrl: process.env.NOVA_BASE_URL ?? file.baseUrl ?? stored.baseUrl,
    apiKey: process.env.NOVA_API_KEY ?? file.apiKey ?? stored.apiKey,
    modelWire: modelWire(process.env.NOVA_MODEL_WIRE ?? file.modelWire ?? stored.wire),
    thinkingLevel: thinkingLevel(process.env.NOVA_THINKING ?? file.thinking, "low"),
    displayName: process.env.NOVA_DISPLAY_NAME ?? file.displayName ?? "there",
    persona: process.env.NOVA_PERSONA ?? file.persona,
    allowPrivateFetch: (process.env.NOVA_ALLOW_PRIVATE_FETCH ?? String(file.allowPrivateFetch ?? false)) === "true",
    piAgentDir,
    sandbox: sandboxMode(process.env.NOVA_SANDBOX ?? file.sandbox, "none"),
    sandboxImage:
      process.env.NOVA_SANDBOX_IMAGE ??
      file.sandboxImage ??
      (sandboxMode(process.env.NOVA_SANDBOX ?? file.sandbox, "none") === "docker"
        ? "nova-agent:latest"
        : "alpine:3.20"),
    sandboxNetwork: sandboxNetworkMode(
      process.env.NOVA_SANDBOX_NETWORK ?? file.sandboxNetwork,
      "deny",
    ),
    sandboxTimeoutSeconds: positiveSeconds(
      process.env.NOVA_SANDBOX_TIMEOUT_SECONDS ?? file.sandboxTimeoutSeconds,
      300,
    ),
    sandboxServer: process.env.NOVA_SANDBOX_SERVER ?? file.sandboxServer,
    sandboxApiKey: process.env.NOVA_SANDBOX_API_KEY ?? file.sandboxApiKey,
    memoryVectors: memoryVectorMode(process.env.NOVA_MEMORY_VECTORS ?? file.memoryVectors, "lexical"),
    memoryRanking: memoryRankingMode(process.env.NOVA_MEMORY_RANKING ?? file.memoryRanking, "tiered"),
    memoryRerank: memoryRerankMode(process.env.NOVA_MEMORY_RERANK ?? file.memoryRerank, "off"),
    memoryBackend: memoryBackendMode(process.env.NOVA_MEMORY_BACKEND ?? file.memoryBackend, "auto"),
    memlogBinary: process.env.NOVA_MEMLOG_BIN ?? file.memlogBinary,
    memlogDataDir: process.env.NOVA_MEMLOG_DATA_DIR ?? file.memlogDataDir,
    memlogTimeoutMs: boundedInteger(process.env.NOVA_MEMLOG_TIMEOUT_MS ?? file.memlogTimeoutMs, 10_000, 1_000, 120_000),
    embeddingBaseUrl: process.env.NOVA_EMBEDDING_BASE_URL ?? file.embeddingBaseUrl,
    embeddingApiKey: process.env.NOVA_EMBEDDING_API_KEY ?? file.embeddingApiKey,
    embeddingModel: process.env.NOVA_EMBEDDING_MODEL ?? file.embeddingModel,
    embeddingDim: embeddingDim(process.env.NOVA_EMBEDDING_DIM ?? file.embeddingDim, 1_536),
    rerankBaseUrl: process.env.NOVA_RERANK_BASE_URL ?? file.rerankBaseUrl,
    rerankApiKey: process.env.NOVA_RERANK_API_KEY ?? file.rerankApiKey,
    rerankModel: process.env.NOVA_RERANK_MODEL ?? file.rerankModel,
    rerankTimeoutMs: positiveMilliseconds(process.env.NOVA_RERANK_TIMEOUT_MS ?? file.rerankTimeoutMs, 8_000),
    rerankCandidates: boundedInteger(process.env.NOVA_RERANK_CANDIDATES ?? file.rerankCandidates, 30, 10, 50),
    channelAutoStart: (process.env.NOVA_CHANNELS_AUTOSTART ?? String(file.channelAutoStart ?? true)) !== "false",
    logEvents: (process.env.NOVA_LOG_EVENTS ?? String(file.logEvents ?? true)) !== "false",
    trustProxy: (process.env.NOVA_TRUST_PROXY ?? String(file.trustProxy ?? false)) === "true",
    schedulerIntervalMs: positiveMilliseconds(
      process.env.NOVA_SCHEDULER_INTERVAL_MS ?? file.schedulerIntervalMs,
      30_000,
    ),
    channelAskTimeoutMs: positiveMilliseconds(
      process.env.NOVA_CHANNEL_TIMEOUT_MS ?? file.channelAskTimeoutMs,
      900_000,
    ),
    heartbeatEnabled: (process.env.NOVA_HEARTBEAT_ENABLED ?? String(file.heartbeatEnabled ?? true)) !== "false",
    heartbeatIntervalMs: positiveMilliseconds(
      process.env.NOVA_HEARTBEAT_INTERVAL_MS ?? file.heartbeatIntervalMs,
      1_800_000,
    ),
    quietHoursStart: positiveInteger(process.env.NOVA_QUIET_HOURS_START ?? file.quietHoursStart, 23),
    quietHoursEnd: positiveInteger(process.env.NOVA_QUIET_HOURS_END ?? file.quietHoursEnd, 8),
    heartbeatDailyBudgetUsd: positiveNumber(process.env.NOVA_HEARTBEAT_BUDGET_USD ?? file.heartbeatDailyBudgetUsd, 0.3),
    memoryAutoAcceptConfidence: positiveNumber(process.env.NOVA_MEMORY_AUTO_ACCEPT ?? file.memoryAutoAcceptConfidence, 0),
    feedbackExportUrl: process.env.NOVA_FEEDBACK_EXPORT_URL ?? file.feedbackExportUrl,
    feedbackExportToken: process.env.NOVA_FEEDBACK_EXPORT_TOKEN ?? file.feedbackExportToken,
    feedbackExportTimeoutMs: positiveMilliseconds(
      process.env.NOVA_FEEDBACK_EXPORT_TIMEOUT_MS ?? file.feedbackExportTimeoutMs,
      5_000,
    ),
  };

  assertSafeSandboxConfig(config.host, config.sandbox);
  mkdirSync(config.dataDir, { recursive: true });
  mkdirSync(config.workspaceDir, { recursive: true });
  return config;
}
