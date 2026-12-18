import type { NovaConfig, MemoryVectorMode } from "../config.ts";
import type { MemoryRerankMode } from "../memory/search.ts";
import type { MemoryRankingMode } from "../memory/types.ts";
import { HttpError } from "../http.ts";
import type { AuthStore } from "./store.ts";

/**
 * Operator-level memory retrieval settings, stored beside the model config.
 *
 * The values are account-wide because one shard owns one memory index; the
 * browser panel is admin-only. A saved value overrides the environment/file
 * config, so a restart is not needed when an idle shard is reopened.
 */
export type MemoryAdminConfig = {
  vectors: MemoryVectorMode;
  ranking: MemoryRankingMode;
  rerank: MemoryRerankMode;
  embeddingBaseUrl?: string;
  embeddingApiKey?: string;
  embeddingModel?: string;
  embeddingDim: number;
  rerankBaseUrl?: string;
  rerankApiKey?: string;
  rerankModel?: string;
  rerankTimeoutMs: number;
  rerankCandidates: number;
};

export type PublicMemoryConfig = Omit<MemoryAdminConfig, "embeddingApiKey" | "rerankApiKey"> & {
  hasEmbeddingApiKey: boolean;
  hasRerankApiKey: boolean;
};

const KEY = "memory.config";
const VECTOR_MODES: readonly MemoryVectorMode[] = ["off", "lexical", "remote"];
const RANKING_MODES: readonly MemoryRankingMode[] = ["tiered", "rrf"];
const RERANK_MODES: readonly MemoryRerankMode[] = ["off", "remote"];

function defaultConfig(config: NovaConfig): MemoryAdminConfig {
  return {
    vectors: config.memoryVectors,
    ranking: config.memoryRanking,
    rerank: config.memoryRerank,
    ...(config.embeddingBaseUrl !== undefined ? { embeddingBaseUrl: config.embeddingBaseUrl } : {}),
    ...(config.embeddingApiKey !== undefined ? { embeddingApiKey: config.embeddingApiKey } : {}),
    ...(config.embeddingModel !== undefined ? { embeddingModel: config.embeddingModel } : {}),
    embeddingDim: config.embeddingDim,
    ...(config.rerankBaseUrl !== undefined ? { rerankBaseUrl: config.rerankBaseUrl } : {}),
    ...(config.rerankApiKey !== undefined ? { rerankApiKey: config.rerankApiKey } : {}),
    ...(config.rerankModel !== undefined ? { rerankModel: config.rerankModel } : {}),
    rerankTimeoutMs: config.rerankTimeoutMs,
    rerankCandidates: config.rerankCandidates,
  };
}

export function effectiveMemoryConfig(config: NovaConfig, stored?: MemoryAdminConfig): MemoryAdminConfig {
  if (!stored) return defaultConfig(config);
  const base = defaultConfig(config);
  return {
    ...base,
    vectors: stored.vectors,
    ranking: stored.ranking,
    rerank: stored.rerank,
    embeddingBaseUrl: stored.embeddingBaseUrl ?? base.embeddingBaseUrl,
    embeddingApiKey: stored.embeddingApiKey ?? base.embeddingApiKey,
    embeddingModel: stored.embeddingModel ?? base.embeddingModel,
    embeddingDim: stored.embeddingDim,
    rerankBaseUrl: stored.rerankBaseUrl ?? base.rerankBaseUrl,
    rerankApiKey: stored.rerankApiKey ?? base.rerankApiKey,
    rerankModel: stored.rerankModel ?? base.rerankModel,
    rerankTimeoutMs: stored.rerankTimeoutMs,
    rerankCandidates: stored.rerankCandidates,
  };
}

function readStored(store: AuthStore): MemoryAdminConfig | undefined {
  const raw = store.getSetting(KEY);
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const value = parsed as Record<string, unknown>;
    if (!VECTOR_MODES.includes(value.vectors as MemoryVectorMode)) return undefined;
    if (!RANKING_MODES.includes(value.ranking as MemoryRankingMode)) return undefined;
    if (!RERANK_MODES.includes(value.rerank as MemoryRerankMode)) return undefined;
    return {
      vectors: value.vectors as MemoryVectorMode,
      ranking: value.ranking as MemoryRankingMode,
      rerank: value.rerank as MemoryRerankMode,
      ...(typeof value.embeddingBaseUrl === "string" ? { embeddingBaseUrl: value.embeddingBaseUrl } : {}),
      ...(typeof value.embeddingApiKey === "string" ? { embeddingApiKey: value.embeddingApiKey } : {}),
      ...(typeof value.embeddingModel === "string" ? { embeddingModel: value.embeddingModel } : {}),
      embeddingDim: finiteInteger(value.embeddingDim, 1_536),
      ...(typeof value.rerankBaseUrl === "string" ? { rerankBaseUrl: value.rerankBaseUrl } : {}),
      ...(typeof value.rerankApiKey === "string" ? { rerankApiKey: value.rerankApiKey } : {}),
      ...(typeof value.rerankModel === "string" ? { rerankModel: value.rerankModel } : {}),
      rerankTimeoutMs: finiteInteger(value.rerankTimeoutMs, 8_000),
      rerankCandidates: finiteInteger(value.rerankCandidates, 30),
    };
  } catch {
    return undefined;
  }
}

export function readMemoryConfig(store: AuthStore): MemoryAdminConfig | undefined {
  return readStored(store);
}

function finiteInteger(value: unknown, fallback: number): number {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function field(value: unknown, name: string, max = 512): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new HttpError(400, `${name} must be a string`);
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  if (trimmed.length > max) throw new HttpError(400, `${name} is too long`);
  return trimmed;
}

function urlField(value: unknown, name: string): string | undefined {
  const raw = field(value, name, 512);
  if (!raw) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new HttpError(400, `${name} must be an absolute http(s) URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new HttpError(400, `${name} must be an absolute http(s) URL`);
  }
  return raw;
}

function secretField(value: unknown, current: string | undefined): string | undefined {
  if (value === null) return undefined;
  if (value === undefined) return current;
  if (typeof value !== "string") throw new HttpError(400, "API key must be a string");
  const trimmed = value.trim();
  return trimmed.length === 0 ? current : trimmed;
}

function boundedInteger(value: unknown, name: string, fallback: number, min: number, max: number): number {
  if (value === undefined || value === null) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new HttpError(400, `${name} must be an integer between ${min} and ${max}`);
  }
  return parsed;
}

export function writeMemoryConfig(
  store: AuthStore,
  body: Record<string, unknown>,
  current: MemoryAdminConfig,
): MemoryAdminConfig {
  const vectors = body.vectors === undefined ? current.vectors : body.vectors;
  const ranking = body.ranking === undefined ? current.ranking : body.ranking;
  const rerank = body.rerank === undefined ? current.rerank : body.rerank;
  if (!VECTOR_MODES.includes(vectors as MemoryVectorMode)) {
    throw new HttpError(400, "vectors must be off, lexical or remote");
  }
  if (!RANKING_MODES.includes(ranking as MemoryRankingMode)) {
    throw new HttpError(400, "ranking must be tiered or rrf");
  }
  if (!RERANK_MODES.includes(rerank as MemoryRerankMode)) {
    throw new HttpError(400, "rerank must be off or remote");
  }
  const embeddingBaseUrl = urlField(body.embeddingBaseUrl, "embeddingBaseUrl");
  const embeddingApiKey = secretField(body.embeddingApiKey, current.embeddingApiKey);
  const embeddingModel = field(body.embeddingModel, "embeddingModel", 200);
  const rerankBaseUrl = urlField(body.rerankBaseUrl, "rerankBaseUrl");
  const rerankApiKey = secretField(body.rerankApiKey, current.rerankApiKey);
  const rerankModel = field(body.rerankModel, "rerankModel", 200);
  const next: MemoryAdminConfig = {
    vectors: vectors as MemoryVectorMode,
    ranking: ranking as MemoryRankingMode,
    rerank: rerank as MemoryRerankMode,
    ...(embeddingBaseUrl !== undefined
      ? { embeddingBaseUrl }
      : current.embeddingBaseUrl !== undefined
        ? { embeddingBaseUrl: current.embeddingBaseUrl }
        : {}),
    ...(embeddingApiKey !== undefined ? { embeddingApiKey } : {}),
    ...(embeddingModel !== undefined
      ? { embeddingModel }
      : current.embeddingModel !== undefined
        ? { embeddingModel: current.embeddingModel }
        : {}),
    embeddingDim: boundedInteger(body.embeddingDim, "embeddingDim", current.embeddingDim, 64, 4_096),
    ...(rerankBaseUrl !== undefined
      ? { rerankBaseUrl }
      : current.rerankBaseUrl !== undefined
        ? { rerankBaseUrl: current.rerankBaseUrl }
        : {}),
    ...(rerankApiKey !== undefined ? { rerankApiKey } : {}),
    ...(rerankModel !== undefined
      ? { rerankModel }
      : current.rerankModel !== undefined
        ? { rerankModel: current.rerankModel }
        : {}),
    rerankTimeoutMs: boundedInteger(body.rerankTimeoutMs, "rerankTimeoutMs", current.rerankTimeoutMs, 1_000, 3_600_000),
    rerankCandidates: boundedInteger(body.rerankCandidates, "rerankCandidates", current.rerankCandidates, 10, 50),
  };
  store.setSetting(KEY, JSON.stringify(next));
  return next;
}

export function publicMemoryConfig(config: MemoryAdminConfig): PublicMemoryConfig {
  const { embeddingApiKey, rerankApiKey, ...rest } = config;
  return {
    ...rest,
    hasEmbeddingApiKey: Boolean(embeddingApiKey),
    hasRerankApiKey: Boolean(rerankApiKey),
  };
}
