import { existsSync, readFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
export type SandboxMode = "none" | "local" | "microsandbox" | "opensandbox";
export type SandboxNetworkMode = "deny" | "allow";
export type MemoryVectorMode = "off" | "lexical" | "remote";

export type AedotConfig = {
  readonly host: string;
  readonly port: number;
  readonly token?: string;
  readonly dataDir: string;
  readonly workspaceDir: string;
  readonly providerId?: string;
  readonly modelId?: string;
  readonly baseUrl?: string;
  readonly apiKey?: string;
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
  readonly embeddingBaseUrl?: string;
  readonly embeddingApiKey?: string;
  readonly embeddingModel?: string;
  readonly embeddingDim: number;
  readonly channelAutoStart: boolean;
  readonly logEvents: boolean;
};

type FileConfig = {
  host?: string;
  port?: number;
  token?: string;
  dataDir?: string;
  workspaceDir?: string;
  provider?: string;
  model?: string;
  baseUrl?: string;
  apiKey?: string;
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
  embeddingBaseUrl?: string;
  embeddingApiKey?: string;
  embeddingModel?: string;
  embeddingDim?: number;
  channelAutoStart?: boolean;
  logEvents?: boolean;
};

const THINKING_LEVELS: readonly ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const SANDBOX_MODES: readonly SandboxMode[] = ["none", "local", "microsandbox", "opensandbox"];
const SANDBOX_NETWORK_MODES: readonly SandboxNetworkMode[] = ["deny", "allow"];
const MEMORY_VECTOR_MODES: readonly MemoryVectorMode[] = ["off", "lexical", "remote"];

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

function embeddingDim(value: string | number | undefined, fallback: number): number {
  const parsed = Number(value ?? fallback);
  return Number.isInteger(parsed) && parsed >= 64 && parsed <= 4_096 ? parsed : fallback;
}

function positiveSeconds(value: string | number | undefined, fallback: number): number {
  const parsed = Number(value ?? fallback);
  return Number.isFinite(parsed) && parsed >= 1 && parsed <= 3_600 ? Math.floor(parsed) : fallback;
}

function resolvePath(input: string | undefined, fallback: string, cwd: string): string {
  const value = input ?? fallback;
  return isAbsolute(value) ? value : resolve(cwd, value);
}

export function loadConfig(cwd = process.cwd()): AedotConfig {
  // Shell environment wins over everything. The user config written by the
  // Magpie agent plugin wins over a project .env, so picking a model in
  // Magpie changes the default the app starts with.
  const shellKeys = new Set(Object.keys(process.env));
  loadDotEnv(join(cwd, ".env"));
  const userConfig = parseEnvFile(join(homedir(), ".aedot", "config.env"));
  for (const [key, value] of Object.entries(userConfig)) {
    if (!shellKeys.has(key)) process.env[key] = value;
  }
  const file = readFileConfig(join(cwd, "aedot.config.json"));

  const host = process.env.AEDOT_HOST ?? file.host ?? "127.0.0.1";
  const portRaw = Number(process.env.AEDOT_PORT ?? file.port ?? 4317);
  const port = Number.isInteger(portRaw) && portRaw > 0 && portRaw < 65_536 ? portRaw : 4317;
  const dataDir = resolvePath(process.env.AEDOT_DATA_DIR ?? file.dataDir, "data", cwd);
  const workspaceDir = resolvePath(process.env.AEDOT_WORKSPACE ?? file.workspaceDir, join(dataDir, "workspace"), cwd);
  const piAgentDir = process.env.PI_AGENT_DIR ?? join(homedir(), ".pi", "agent");

  const config: AedotConfig = {
    host,
    port,
    token: process.env.AEDOT_TOKEN ?? file.token,
    dataDir,
    workspaceDir,
    providerId: process.env.AEDOT_PROVIDER ?? file.provider,
    modelId: process.env.AEDOT_MODEL ?? file.model,
    baseUrl: process.env.AEDOT_BASE_URL ?? file.baseUrl,
    apiKey: process.env.AEDOT_API_KEY ?? file.apiKey,
    thinkingLevel: thinkingLevel(process.env.AEDOT_THINKING ?? file.thinking, "medium"),
    displayName: process.env.AEDOT_DISPLAY_NAME ?? file.displayName ?? "there",
    persona: process.env.AEDOT_PERSONA ?? file.persona,
    allowPrivateFetch: (process.env.AEDOT_ALLOW_PRIVATE_FETCH ?? String(file.allowPrivateFetch ?? false)) === "true",
    piAgentDir,
    sandbox: sandboxMode(process.env.AEDOT_SANDBOX ?? file.sandbox, "none"),
    sandboxImage:
      process.env.AEDOT_SANDBOX_IMAGE ?? file.sandboxImage ?? "alpine:3.20",
    sandboxNetwork: sandboxNetworkMode(
      process.env.AEDOT_SANDBOX_NETWORK ?? file.sandboxNetwork,
      "deny",
    ),
    sandboxTimeoutSeconds: positiveSeconds(
      process.env.AEDOT_SANDBOX_TIMEOUT_SECONDS ?? file.sandboxTimeoutSeconds,
      300,
    ),
    sandboxServer: process.env.AEDOT_SANDBOX_SERVER ?? file.sandboxServer,
    sandboxApiKey: process.env.AEDOT_SANDBOX_API_KEY ?? file.sandboxApiKey,
    memoryVectors: memoryVectorMode(process.env.AEDOT_MEMORY_VECTORS ?? file.memoryVectors, "lexical"),
    embeddingBaseUrl: process.env.AEDOT_EMBEDDING_BASE_URL ?? file.embeddingBaseUrl,
    embeddingApiKey: process.env.AEDOT_EMBEDDING_API_KEY ?? file.embeddingApiKey,
    embeddingModel: process.env.AEDOT_EMBEDDING_MODEL ?? file.embeddingModel,
    embeddingDim: embeddingDim(process.env.AEDOT_EMBEDDING_DIM ?? file.embeddingDim, 1_536),
    channelAutoStart: (process.env.AEDOT_CHANNELS_AUTOSTART ?? String(file.channelAutoStart ?? true)) !== "false",
    logEvents: (process.env.AEDOT_LOG_EVENTS ?? String(file.logEvents ?? true)) !== "false",
  };

  mkdirSync(config.dataDir, { recursive: true });
  mkdirSync(config.workspaceDir, { recursive: true });
  return config;
}
