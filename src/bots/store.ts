import { randomUUID } from "node:crypto";
import type { BotItem } from "../docs.ts";
import { HttpError } from "../http.ts";

/**
 * Named assistants, stored in the account shard.
 *
 * The account-level persona stays the fallback for conversations that are not
 * bound to a bot, so an existing install keeps working without a migration:
 * `botId === null` means "use the account persona".
 */

export const BOT_NAME_MAX = 40;
export const BOT_DESCRIPTION_MAX = 160;
export const BOT_PROMPT_MAX = 20_000;
export const BOT_COLOR_MAX = 32;
export const MAX_BOTS = 24;

export const DEFAULT_BOT_COLORS = ["#111827", "#2563eb", "#7c3aed", "#0f766e", "#b45309", "#be123c"];
const COLOR_PATTERN = /^#[0-9a-f]{6}$/i;

/**
 * The implicit assistant every account has before it creates its own.
 *
 * Its name is the product, not `persona.displayName`: that field is what the
 * assistant calls the *user* ("there"), and reusing it here named the bot
 * after the person talking to it.
 */
export function defaultBot(instructions?: string): BotItem {
  return {
    id: "default",
    name: "nova",
    description: "默认助手",
    identity: "",
    soul: "",
    agents: instructions ?? "",
    tools: "",
    promptMode: "append",
    color: DEFAULT_BOT_COLORS[0],
    isDefault: true,
    createdAt: 0,
    updatedAt: 0,
  };
}

function text(value: unknown, label: string, max: number, required: boolean): string {
  if (value === undefined || value === null) {
    if (required) throw new HttpError(400, `${label} is required`);
    return "";
  }
  if (typeof value !== "string") throw new HttpError(400, `${label} must be a string`);
  const trimmed = value.trim();
  if (required && trimmed.length === 0) throw new HttpError(400, `${label} must not be empty`);
  if (trimmed.length > max) throw new HttpError(400, `${label} must be at most ${max} characters`);
  return trimmed;
}

export function readBotInput(body: Record<string, unknown>): {
  name: string;
  description: string;
  identity: string;
  soul: string;
  agents: string;
  tools: string;
  promptMode: "append" | "replace";
  avatarEmoji?: string;
  avatarShape?: string;
  color: string;
  provider?: string;
  modelId?: string;
  delegate: boolean;
  delegateTools: string[];
} {
  const provider = text(body.provider, "provider", 64, false);
  const modelId = text(body.modelId, "modelId", 200, false);
  if ((provider && !modelId) || (!provider && modelId)) {
    throw new HttpError(400, "provider and modelId must be set together");
  }
  const promptMode = body.promptMode === "replace" ? "replace" : "append";
  const delegateTools = toolNames(body.delegateTools);
  return {
    name: text(body.name, "name", BOT_NAME_MAX, true),
    description: text(body.description, "description", BOT_DESCRIPTION_MAX, false),
    identity: text(body.identity, "identity", BOT_PROMPT_MAX, false),
    soul: text(body.soul, "soul", BOT_PROMPT_MAX, false),
    agents: text(body.agents, "agents", BOT_PROMPT_MAX, false),
    tools: text(body.tools, "tools", BOT_PROMPT_MAX, false),
    promptMode,
    ...(text(body.avatarEmoji, "avatarEmoji", 8, false)
      ? { avatarEmoji: text(body.avatarEmoji, "avatarEmoji", 8, false) }
      : {}),
    ...(text(body.avatarShape, "avatarShape", 32, false)
      ? { avatarShape: text(body.avatarShape, "avatarShape", 32, false) }
      : {}),
    color: color(body.color),
    delegate: body.delegate === true,
    delegateTools,
    ...(provider ? { provider, modelId } : {}),
  };
}

/**
 * Normalises the delegate tool allowlist.
 *
 * The names are tool ids, not a free-text prompt: a lowercase id with digits
 * and underscores, deduped, bounded so a pasted wall cannot reach the store.
 */
function toolNames(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new HttpError(400, "delegateTools must be an array");
  const names: string[] = [];
  for (const raw of value) {
    if (typeof raw !== "string") throw new HttpError(400, "each delegate tool must be a string");
    const name = raw.trim();
    if (name.length === 0) continue;
    if (!/^[a-z][a-z0-9_]{0,63}$/.test(name)) {
      throw new HttpError(400, "delegate tool names must be lowercase tool ids such as write_file");
    }
    if (!names.includes(name)) names.push(name);
    if (names.length > 16) throw new HttpError(400, "at most 16 delegate tools are allowed");
  }
  return names;
}

/** Only a flat hex colour may reach the UI, where it becomes a style value. */
function color(value: unknown): string {
  const raw = text(value, "color", BOT_COLOR_MAX, false);
  if (raw === "") return DEFAULT_BOT_COLORS[0];
  if (!COLOR_PATTERN.test(raw)) throw new HttpError(400, "color must be a hex colour such as #2563eb");
  return raw;
}

export function newBot(
  input: ReturnType<typeof readBotInput>,
  now: number = Date.now(),
): BotItem {
  return {
    id: randomUUID(),
    name: input.name,
    description: input.description,
    identity: input.identity,
    soul: input.soul,
    agents: input.agents,
    tools: input.tools,
    promptMode: input.promptMode,
    ...(input.avatarEmoji ? { avatarEmoji: input.avatarEmoji } : {}),
    ...(input.avatarShape ? { avatarShape: input.avatarShape } : {}),
    color: input.color,
    ...(input.delegate ? { delegate: true } : {}),
    ...(input.delegateTools.length > 0 ? { delegateTools: [...input.delegateTools] } : {}),
    ...(input.provider ? { provider: input.provider } : {}),
    ...(input.modelId ? { modelId: input.modelId } : {}),
    createdAt: now,
    updatedAt: now,
  };
}

export function applyBotInput(
  bot: BotItem,
  input: ReturnType<typeof readBotInput>,
  now: number = Date.now(),
): void {
  bot.name = input.name;
  bot.description = input.description;
  bot.identity = input.identity;
  bot.soul = input.soul;
  bot.agents = input.agents;
  bot.tools = input.tools;
  bot.promptMode = input.promptMode;
  if (input.avatarEmoji) bot.avatarEmoji = input.avatarEmoji;
  else delete bot.avatarEmoji;
  if (input.avatarShape) bot.avatarShape = input.avatarShape;
  else delete bot.avatarShape;
  bot.color = input.color;
  if (input.delegate) bot.delegate = true;
  else delete bot.delegate;
  if (input.delegateTools.length > 0) bot.delegateTools = [...input.delegateTools];
  else delete bot.delegateTools;
  if (input.provider && input.modelId) {
    bot.provider = input.provider;
    bot.modelId = input.modelId;
  } else {
    delete bot.provider;
    delete bot.modelId;
  }
  bot.updatedAt = now;
}
