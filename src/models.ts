import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createModels, createProvider, getSupportedThinkingLevels, type Api, type Model, type Models, type ProviderId } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { googleGenerativeAIApi } from "@earendil-works/pi-ai/api/google-generative-ai.lazy";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { deepseekProvider } from "@earendil-works/pi-ai/providers/deepseek";
import { googleProvider } from "@earendil-works/pi-ai/providers/google";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { openrouterProvider } from "@earendil-works/pi-ai/providers/openrouter";
import type { NovaConfig, ThinkingLevel } from "./config.ts";

/** Thrown when no provider can be resolved; the server maps it to a 503. */
export class ModelNotConfiguredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ModelNotConfiguredError";
  }
}

export type ModelInfo = {
  readonly provider: string;
  readonly id: string;
  readonly name: string;
  readonly reasoning: boolean;
  readonly contextWindow: number;
  readonly maxTokens: number;
  readonly input: readonly string[];
  /** Thinking levels the provider actually accepts for this model, lowest first. */
  readonly supportedThinkingLevels: readonly ThinkingLevel[];
};

const THINKING_ORDER: readonly ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/**
 * The level a request should actually use for `model`.
 *
 * pi-ai clamps an unsupported level *up* (for example `medium` on a model
 * that only lists `low` and `high` becomes `high`), which silently makes a
 * conversation slower than the person asked for. For a latency-sensitive
 * client we clamp down instead: take the highest supported level at or below
 * the request, and fall back to the lowest supported level when there is none.
 */
export function effectiveThinkingLevel(model: Model<Api> | undefined, requested: ThinkingLevel | undefined): ThinkingLevel {
  if (!model) return requested ?? "low";
  const supported = getSupportedThinkingLevels(model) as ThinkingLevel[];
  if (supported.length === 0) return "off";
  const wanted = requested ?? "low";
  if (supported.includes(wanted)) return wanted;
  const index = THINKING_ORDER.indexOf(wanted);
  if (index === -1) return supported[0] ?? "low";
  for (let i = index; i >= 0; i--) {
    const candidate = THINKING_ORDER[i]!;
    if (supported.includes(candidate)) return candidate;
  }
  return supported[0] ?? "low";
}

export type AgentModelSetup = {
  readonly models: Models;
  readonly providerId: string;
  readonly modelId: string;
  readonly thinkingLevel: ThinkingLevel;
  readonly modelsInfo: readonly ModelInfo[];
  readonly modelName: string;
  readonly source: string;
};

type RawModel = {
  id: string;
  name?: string;
  api?: string;
  contextWindow?: number;
  maxTokens?: number;
  reasoning?: boolean;
  input?: Array<"text" | "image">;
  cost?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
  thinkingLevelMap?: Record<string, string | null>;
};

type RawProvider = {
  api?: string;
  baseUrl?: string;
  apiKey?: string;
  compat?: Record<string, unknown>;
  models?: RawModel[];
};

type RawModelsFile = {
  providers?: Record<string, RawProvider>;
};

type RawSettings = {
  defaultProvider?: string;
  defaultModel?: string;
};


function readJson<T>(path: string): T | undefined {
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return undefined;
  }
}

function stripProviderPrefix(modelId: string, providerId: string): string {
  return modelId.startsWith(`${providerId}/`) ? modelId.slice(providerId.length + 1) : modelId;
}

function toModel(raw: RawModel, providerId: string, baseUrl: string, providerCompat: Record<string, unknown> | undefined): Model<"openai-completions"> | undefined {
  const api = raw.api ?? "openai-completions";
  if (api !== "openai-completions") return undefined;
  const contextWindow = raw.contextWindow ?? 128_000;
  return {
    id: raw.id,
    name: raw.name ?? raw.id,
    api: "openai-completions",
    provider: providerId as ProviderId,
    baseUrl,
    reasoning: raw.reasoning ?? false,
    input: raw.input ?? ["text"],
    cost: {
      input: raw.cost?.input ?? 0,
      output: raw.cost?.output ?? 0,
      cacheRead: raw.cost?.cacheRead ?? 0,
      cacheWrite: raw.cost?.cacheWrite ?? 0,
    },
    contextWindow,
    maxTokens: raw.maxTokens ?? Math.min(16_384, Math.max(1_024, Math.floor(contextWindow / 8))),
    thinkingLevelMap: raw.thinkingLevelMap,
    compat: providerCompat as never,
  };
}

/**
 * Reuse the model gateway that the local pi CLI already knows about. This keeps
 * nova runnable on a machine with pi configured, without copying credentials
 * into this repository.
 */
function fromPiConfig(config: NovaConfig): AgentModelSetup | undefined {
  const modelsFile = readJson<RawModelsFile>(join(config.piAgentDir, "models.json"));
  if (!modelsFile?.providers) return undefined;
  const settings = readJson<RawSettings>(join(config.piAgentDir, "settings.json")) ?? {};
  const providerId = config.providerId ?? settings.defaultProvider ?? Object.keys(modelsFile.providers)[0];
  if (!providerId) return undefined;
  const rawProvider = modelsFile.providers[providerId];
  if (!rawProvider?.baseUrl || !rawProvider.models?.length) return undefined;

  // Magpie's agent plugin writes the gateway address and a per-agent key into
  // ~/.nova/config.env; prefer those over the static pi config.
  const baseUrl = config.baseUrl ?? rawProvider.baseUrl;
  const apiKey = config.apiKey ?? rawProvider.apiKey;
  const models: Model<"openai-completions">[] = [];
  for (const raw of rawProvider.models) {
    const model = toModel({ ...raw, api: raw.api ?? rawProvider.api }, providerId, baseUrl, rawProvider.compat);
    if (model) models.push(model);
  }
  if (models.length === 0) return undefined;

  const requested = config.modelId ?? settings.defaultModel ?? models[0]?.id;
  const modelId = requested ? stripProviderPrefix(requested, providerId) : undefined;
  if (!modelId || !models.some((model) => model.id === modelId)) return undefined;

  const collection = createModels();
  collection.setProvider(
    createProvider({
      id: providerId,
      name: providerId,
      auth: {
        apiKey: {
          name: `${providerId} API key`,
          resolve: async () => ({
            auth: apiKey ? { apiKey } : {},
            source: apiKey ? (config.apiKey ? "nova user config" : "pi models.json") : "keyless",
          }),
        },
      },
      models,
      api: openAICompletionsApi(),
    }),
  );

  return {
    models: collection,
    providerId,
    modelId,
    thinkingLevel: effectiveThinkingLevel(models.find((model) => model.id === modelId), config.thinkingLevel),
    modelsInfo: models.map(modelInfo),
    modelName: models.find((model) => model.id === modelId)?.name ?? modelId,
    source: config.baseUrl !== undefined || config.apiKey !== undefined
      ? "nova user config (Magpie)"
      : `pi config (${join(config.piAgentDir, "models.json")})`,
  };
}

/** Well-known base URLs for providers whose API is OpenAI-compatible. */
const KNOWN_BASE_URLS: Record<string, string> = {
  openrouter: "https://openrouter.ai/api/v1",
  openai: "https://api.openai.com/v1",
  deepseek: "https://api.deepseek.com",
  groq: "https://api.groq.com/openai/v1",
  together: "https://api.together.xyz/v1",
  moonshot: "https://api.moonshot.cn/v1",
  mistral: "https://api.mistral.ai/v1",
  xai: "https://api.x.ai/v1",
  zai: "https://api.z.ai/api/paas/v4",
  minimax: "https://api.minimax.chat/v1",
  anthropic: "https://api.anthropic.com",
  google: "https://generativelanguage.googleapis.com",
  ollama: "http://127.0.0.1:11434/v1",
  lmstudio: "http://127.0.0.1:1234/v1",
  vllm: "http://127.0.0.1:8000/v1",
};

/** Local runtimes are keyless: the SDK still wants a bearer value, and the
 * server ignores it. Without this a fresh offline install fails on "No API
 * key for provider". */
const KEYLESS_PROVIDERS = new Set(["ollama", "lmstudio", "vllm"]);

/**
 * Builds a setup from an explicit provider + model + key, with no pi config and
 * no environment variables.
 *
 * This is the path the admin model panel uses. It covers OpenAI-compatible
 * providers (the common case for a self-hosted assistant); anything that needs
 * a different wire protocol still goes through pi config.
 */
function fromExplicitConfig(config: NovaConfig): AgentModelSetup | undefined {
  if (!config.providerId || !config.modelId) return undefined;
  const providerId = config.providerId;
  const baseUrl = config.baseUrl ?? KNOWN_BASE_URLS[providerId.toLowerCase()];
  if (!baseUrl) return undefined;

  const modelId = stripProviderPrefix(config.modelId, providerId);
  const model = toModel(
    { id: modelId, name: modelId, contextWindow: 128_000, maxTokens: 16_384 },
    providerId,
    baseUrl,
    undefined,
  );
  if (!model) return undefined;

  const apiKey = config.apiKey ?? (KEYLESS_PROVIDERS.has(providerId.toLowerCase()) ? "local" : undefined);
  // Wire protocol follows the provider family. A custom id keeps the
  // OpenAI-compatible default, which is what self-hosted gateways speak.
  const normalized = providerId.toLowerCase();
  // An explicit wire wins: a gateway can expose an Anthropic-shaped endpoint
  // under any provider id, and guessing from the name would break it.
  const wire = config.modelWire
    ?? (normalized === "anthropic" ? "anthropic" : normalized === "google" || normalized === "gemini" ? "google" : "openai");
  const api =
    wire === "anthropic"
      ? anthropicMessagesApi()
      : wire === "google"
        ? googleGenerativeAIApi()
        : openAICompletionsApi();
  const collection = createModels();
  collection.setProvider(
    createProvider({
      id: providerId,
      name: providerId,
      baseUrl,
      auth: {
        apiKey: {
          name: `${providerId} API key`,
          resolve: async () => ({
            auth: apiKey ? { apiKey } : {},
            source: KEYLESS_PROVIDERS.has(providerId.toLowerCase()) ? "local, no key" : "nova model settings",
          }),
        },
      },
      models: [model],
      api,
    }),
  );

  return {
    models: collection,
    providerId,
    modelId,
    thinkingLevel: effectiveThinkingLevel(model, config.thinkingLevel),
    modelsInfo: [modelInfo(model)],
    modelName: model.name,
    source: "nova model settings",
  };
}

function fromEnvironment(config: NovaConfig): AgentModelSetup | undefined {
  const env = process.env;
  const candidates = [
    { id: "openrouter", key: env.OPENROUTER_API_KEY, factory: openrouterProvider },
    { id: "anthropic", key: env.ANTHROPIC_API_KEY, factory: anthropicProvider },
    { id: "openai", key: env.OPENAI_API_KEY, factory: openaiProvider },
    { id: "deepseek", key: env.DEEPSEEK_API_KEY, factory: deepseekProvider },
    { id: "google", key: env.GOOGLE_API_KEY ?? env.GEMINI_API_KEY, factory: googleProvider },
  ].filter((candidate) => candidate.key !== undefined && candidate.key.length > 0);

  if (candidates.length === 0) return undefined;
  const selected = candidates.find((candidate) => candidate.id === config.providerId) ?? candidates[0];
  if (!selected) return undefined;

  const collection = createModels();
  collection.setProvider(selected.factory());
  const available = collection.getModels(selected.id);
  const modelId = config.modelId ?? available[0]?.id;
  if (!modelId || !available.some((model) => model.id === modelId)) return undefined;

  return {
    models: collection,
    providerId: selected.id,
    modelId,
    thinkingLevel: effectiveThinkingLevel(available.find((model) => model.id === modelId), config.thinkingLevel),
    modelsInfo: available.map(modelInfo),
    modelName: available.find((model) => model.id === modelId)?.name ?? modelId,
    source: `${selected.id} environment credentials`,
  };
}

function modelInfo(model: Model<Api>): ModelInfo {
  return {
    provider: model.provider,
    id: model.id,
    name: model.name,
    reasoning: model.reasoning,
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
    input: model.input,
    supportedThinkingLevels: getSupportedThinkingLevels(model) as ThinkingLevel[],
  };
}

export type ModelSetupOptions = {
  /**
   * Test the explicit provider/model/baseUrl/key even when a pi models.json is
   * present. The admin panel probes a draft, so a same-named provider in the
   * local pi config must not shadow the values the operator just typed.
   */
  readonly preferExplicit?: boolean;
};

export function createAgentModelSetup(config: NovaConfig, options: ModelSetupOptions = {}): AgentModelSetup {
  const setup = options.preferExplicit
    ? (fromExplicitConfig(config) ?? fromEnvironment(config) ?? fromPiConfig(config))
    : (fromPiConfig(config) ?? fromEnvironment(config) ?? fromExplicitConfig(config));
  if (!setup) {
    throw new ModelNotConfiguredError(
      [
        "No model provider found.",
        "Set OPENROUTER_API_KEY / OPENAI_API_KEY / ANTHROPIC_API_KEY / DEEPSEEK_API_KEY, or configure pi",
        `with a provider in ${join(config.piAgentDir, "models.json")}.`,
      ].join(" "),
    );
  }
  return setup;
}

export function assertModel(setup: AgentModelSetup, providerId: string, modelId: string): void {
  const model = setup.models.getModel(providerId as ProviderId, modelId);
  if (!model) throw new Error(`Unknown model ${providerId}/${modelId}`);
}

export type ModelProbeResult = {
  readonly ok: boolean;
  /** Short human-readable reason, suitable for a toast or a log line. */
  readonly detail: string;
  readonly latencyMs: number;
  readonly model: string;
  /** First characters of the reply, when the provider returned text. */
  readonly sample?: string;
};

/**
 * Sends one minimal completion to prove the configured provider, base URL and
 * key actually work.
 *
 * `modelStatus()` only proves that a model can be *resolved*; a wrong key or a
 * base URL that is not OpenAI-compatible still looks "ready" there. The admin
 * panel's test button needs the round trip, so this performs it with a tiny
 * token budget and a hard timeout.
 */
export async function probeModel(config: NovaConfig, timeoutMs = 15_000): Promise<ModelProbeResult> {
  const startedAt = Date.now();
  let setup: AgentModelSetup;
  try {
    setup = createAgentModelSetup(config, { preferExplicit: true });
  } catch (error) {
    return {
      ok: false,
      detail: error instanceof Error ? error.message : String(error),
      latencyMs: Date.now() - startedAt,
      model: "unresolved",
    };
  }

  const label = `${setup.providerId}/${setup.modelId}`;
  const model = setup.models.getModel(setup.providerId as ProviderId, setup.modelId);
  if (!model) {
    return { ok: false, detail: `Unknown model ${label}`, latencyMs: Date.now() - startedAt, model: label };
  }

  try {
    const message = await setup.models.complete(
      model,
      { messages: [{ role: "user", content: "Reply with the single word: pong", timestamp: Date.now() }] },
      { maxTokens: 32, signal: AbortSignal.timeout(timeoutMs) },
    );
    const latencyMs = Date.now() - startedAt;

    if (message.stopReason === "error") {
      return {
        ok: false,
        detail: message.errorMessage ?? "provider returned an error",
        latencyMs,
        model: label,
      };
    }
    if (message.stopReason === "aborted") {
      return { ok: false, detail: `timed out after ${Math.round(timeoutMs / 1000)}s`, latencyMs, model: label };
    }

    const text = message.content
      .filter((part): part is { type: "text"; text: string } => part.type === "text")
      .map((part) => part.text)
      .join("")
      .trim();
    return {
      ok: true,
      detail: text ? `replied in ${latencyMs} ms` : `connected in ${latencyMs} ms (empty reply)`,
      latencyMs,
      model: label,
      sample: text ? text.slice(0, 120) : undefined,
    };
  } catch (error) {
    const latencyMs = Date.now() - startedAt;
    const raw = error instanceof Error ? error.message : String(error);
    const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
    return {
      ok: false,
      detail: timedOut ? `timed out after ${Math.round(timeoutMs / 1000)}s` : raw,
      latencyMs,
      model: label,
    };
  }
}

export function setThinkingLevel(level: string): ThinkingLevel | undefined {
  return (THINKING_ORDER as readonly string[]).includes(level) ? (level as ThinkingLevel) : undefined;
}
