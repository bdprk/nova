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

/** Reads the stored model config, or undefined when the admin has not set one. */
export function readModelConfig(store: AuthStore): ModelConfig | undefined {
  const provider = store.getSetting(KEYS.provider);
  const model = store.getSetting(KEYS.model);
  if (!provider || !model) return undefined;
  return {
    provider,
    model,
    baseUrl: store.getSetting(KEYS.baseUrl),
    apiKey: store.getSetting(KEYS.apiKey),
    ...wireOf(store.getSetting(KEYS.wire)),
  };
}

/** The shape sent to the browser: the API key is reduced to "is one set". */
export function publicModelConfig(store: AuthStore): (Omit<ModelConfig, "apiKey"> & { hasApiKey: boolean }) | undefined {
  const config = readModelConfig(store);
  if (!config) return undefined;
  return {
    provider: config.provider,
    model: config.model,
    baseUrl: config.baseUrl,
    wire: config.wire,
    hasApiKey: Boolean(config.apiKey),
  };
}

export function writeModelConfig(store: AuthStore, body: Record<string, unknown>): ModelConfig {
  const config = parseModelConfigInput(body);

  store.setSetting(KEYS.provider, config.provider);
  store.setSetting(KEYS.model, config.model);
  if (config.baseUrl) store.setSetting(KEYS.baseUrl, config.baseUrl);
  else store.deleteSetting(KEYS.baseUrl);
  if (config.apiKey) store.setSetting(KEYS.apiKey, config.apiKey);
  if (config.wire) store.setSetting(KEYS.wire, config.wire);
  else store.deleteSetting(KEYS.wire);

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

export function clearModelConfig(store: AuthStore): void {
  for (const key of Object.values(KEYS)) store.deleteSetting(key);
}
