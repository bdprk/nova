import { HttpError } from "../http.ts";
import type { AuthStore } from "./store.ts";

/**
 * The operator-level model settings, stored in `auth.sqlite` so they are shared
 * by every account and survive a restart.
 *
 * These override the pi config and provider environment variables. They exist
 * because a fresh install with no key used to boot, accept a registration, and
 * then fail every request with a raw "set an environment variable" message.
 * The admin now configures the model once, in the browser.
 */

/** The wire dialect an OpenAI-compatible-looking base URL actually speaks. */
export type ModelWire = "openai" | "anthropic" | "google";

export type ModelConfig = {
  provider: string;
  model: string;
  baseUrl?: string;
  apiKey?: string;
  /** Optional override for gateways that do not advertise their dialect. */
  wire?: ModelWire;
};

const KEYS = {
  provider: "model.provider",
  model: "model.model",
  baseUrl: "model.baseUrl",
  apiKey: "model.apiKey",
  wire: "model.wire",
} as const;

const MAX_FIELD = 512;
const PROVIDER_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/;

function field(value: unknown, name: string, max = MAX_FIELD): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new HttpError(400, `${name} must be a string`);
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  if (trimmed.length > max) throw new HttpError(400, `${name} is too long`);
  return trimmed;
}

function keysFor(userId?: string) {
  const prefix = userId ? `user.${userId}.` : "";
  return {
    provider: `${prefix}${KEYS.provider}`,
    model: `${prefix}${KEYS.model}`,
    baseUrl: `${prefix}${KEYS.baseUrl}`,
    apiKey: `${prefix}${KEYS.apiKey}`,
    wire: `${prefix}${KEYS.wire}`,
  };
}

/** Reads the stored model config, or undefined when not set. */
export function readModelConfig(store: AuthStore, userId?: string): ModelConfig | undefined {
  const k = keysFor(userId);
  const provider = store.getSetting(k.provider);
  const model = store.getSetting(k.model);
  if (!provider || !model) return undefined;
  return {
    provider,
    model,
    baseUrl: store.getSetting(k.baseUrl),
    apiKey: store.getSetting(k.apiKey),
    ...wireOf(store.getSetting(k.wire)),
  };
}

/** The shape sent to the browser: the API key is reduced to "is one set". */
export function publicModelConfig(store: AuthStore, userId?: string): (Omit<ModelConfig, "apiKey"> & { hasApiKey: boolean }) | undefined {
  const config = readModelConfig(store, userId);
  if (!config) return undefined;
  return {
    provider: config.provider,
    model: config.model,
    baseUrl: config.baseUrl,
    wire: config.wire,
    hasApiKey: Boolean(config.apiKey),
  };
}

export function writeModelConfig(store: AuthStore, body: Record<string, unknown>, userId?: string): ModelConfig {
  const config = parseModelConfigInput(body);
  const k = keysFor(userId);

  store.setSetting(k.provider, config.provider);
  store.setSetting(k.model, config.model);
  if (config.baseUrl) store.setSetting(k.baseUrl, config.baseUrl);
  else store.deleteSetting(k.baseUrl);
  if (config.apiKey) store.setSetting(k.apiKey, config.apiKey);
  if (config.wire) store.setSetting(k.wire, config.wire);
  else store.deleteSetting(k.wire);

  return config;
}

/**
 * Validates a model form without persisting it.
 *
 * The admin panel tests a draft before saving, so the same rules have to run
 * on a body that is not written yet. `current` supplies the fields the form
 * intentionally leaves blank: an empty API key means "keep the stored one".
 */
export function parseModelConfigInput(body: Record<string, unknown>, current?: ModelConfig): ModelConfig {
  const provider = field(body.provider, "provider", 64);
  const model = field(body.model, "model", 200);
  if (!provider || !PROVIDER_PATTERN.test(provider)) {
    throw new HttpError(400, "provider must be a short provider id, for example openrouter");
  }
  if (!model || !MODEL_PATTERN.test(model)) {
    throw new HttpError(400, "model must be a model id, for example deepseek/deepseek-chat");
  }
  const baseUrl = field(body.baseUrl, "baseUrl", 300);
  if (baseUrl) {
    let parsed: URL;
    try {
      parsed = new URL(baseUrl);
    } catch {
      throw new HttpError(400, "baseUrl must be an absolute http(s) URL");
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new HttpError(400, "baseUrl must be an absolute http(s) URL");
    }
  }
  const apiKey = field(body.apiKey, "apiKey", MAX_FIELD);
  const wireRaw = field(body.wire, "wire", 24);
  const wire = wireRaw === undefined
    ? current?.wire
    : wireRaw === "openai" || wireRaw === "anthropic" || wireRaw === "google"
      ? wireRaw
      : (() => { throw new HttpError(400, "wire must be openai, anthropic or google"); })();

  return {
    provider,
    model,
    baseUrl: baseUrl ?? current?.baseUrl,
    apiKey: apiKey ?? current?.apiKey,
    ...(wire ? { wire } : {}),
  };
}

function wireOf(value: string | undefined): { wire?: ModelWire } {
  return value === "openai" || value === "anthropic" || value === "google" ? { wire: value } : {};
}

export function clearModelConfig(store: AuthStore, userId?: string): void {
  const k = keysFor(userId);
  for (const key of Object.values(k)) store.deleteSetting(key);
}

export type SavedModelProfile = ModelConfig & { id: string };
export type PublicModelProfile = Omit<SavedModelProfile, "apiKey"> & { hasApiKey: boolean };

function profilesKey(userId?: string): string {
  return userId ? `user.${userId}.model.profiles` : "model.profiles";
}

export function readModelProfiles(store: AuthStore, userId?: string): SavedModelProfile[] {
  const raw = store.getSetting(profilesKey(userId));
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function publicModelProfiles(store: AuthStore, userId?: string): PublicModelProfile[] {
  return readModelProfiles(store, userId).map(({ apiKey, ...rest }) => ({
    ...rest,
    hasApiKey: Boolean(apiKey),
  }));
}

export function upsertModelProfile(store: AuthStore, config: ModelConfig, userId?: string): SavedModelProfile[] {
  const list = readModelProfiles(store, userId);
  const sig = `${config.provider}|${config.model}|${config.baseUrl ?? ""}`;
  const idx = list.findIndex((item) => `${item.provider}|${item.model}|${item.baseUrl ?? ""}` === sig);
  if (idx >= 0) {
    list[idx] = { ...list[idx], ...config, apiKey: config.apiKey ?? list[idx].apiKey };
  } else {
    list.unshift({ ...config, id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}` });
  }
  store.setSetting(profilesKey(userId), JSON.stringify(list.slice(0, 20)));
  return list;
}

export function selectModelProfile(store: AuthStore, profileId: string, userId?: string): ModelConfig | undefined {
  const found = readModelProfiles(store, userId).find((item) => item.id === profileId);
  if (!found) return undefined;
  return writeModelConfig(store, found, userId);
}

export function deleteModelProfile(store: AuthStore, profileId: string, userId?: string): SavedModelProfile[] {
  const next = readModelProfiles(store, userId).filter((item) => item.id !== profileId);
  store.setSetting(profilesKey(userId), JSON.stringify(next));
  return next;
}
