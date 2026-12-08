import { randomUUID } from "node:crypto";
import type { BotGroupItem } from "../docs.ts";
import { HttpError } from "../http.ts";

/**
 * Multi-bot groups.
 *
 * A group is a named roster, not a second agent runtime: a conversation still
 * has one speaker per turn, and every tool, approval and reply stays inside
 * that one durable conversation. This keeps the group feature additive: if it
 * is disabled or empty, the single-bot path is unchanged.
 */

export const GROUP_NAME_MAX = 40;
export const GROUP_DESCRIPTION_MAX = 160;
export const MAX_GROUP_MEMBERS = 8;
export const MAX_GROUPS = 12;
/** Bots can be addressed explicitly, and a mention is a name at the start. */
export const MENTION_MAX = 40;

export function readGroupInput(body: Record<string, unknown>): {
  name: string;
  description: string;
  botIds: string[];
  defaultBotId?: string;
} {
  const name = text(body.name, "name", GROUP_NAME_MAX, true);
  const description = text(body.description, "description", GROUP_DESCRIPTION_MAX, false);
  const botIds: string[] = [];
  if (body.botIds !== undefined && !Array.isArray(body.botIds)) {
    throw new HttpError(400, "botIds must be an array");
  }
  for (const raw of (body.botIds as unknown[] | undefined) ?? []) {
    if (typeof raw !== "string") throw new HttpError(400, "each bot id must be a string");
    const id = raw.trim();
    if (id === "") continue;
    if (!botIds.includes(id)) botIds.push(id);
  }
  if (botIds.length === 0) throw new HttpError(400, "a group needs at least one bot");
  if (botIds.length > MAX_GROUP_MEMBERS) {
    throw new HttpError(400, `a group can hold at most ${MAX_GROUP_MEMBERS} bots`);
  }
  const defaultBotId = text(body.defaultBotId, "defaultBotId", 64, false) || undefined;
  if (defaultBotId && !botIds.includes(defaultBotId)) {
    throw new HttpError(400, "defaultBotId must be one of the group members");
  }
  return { name, description, botIds, ...(defaultBotId ? { defaultBotId } : {}) };
}

export function newGroup(
  input: ReturnType<typeof readGroupInput>,
  now: number = Date.now(),
): BotGroupItem {
  return {
    id: randomUUID(),
    name: input.name,
    description: input.description,
    botIds: [...input.botIds],
    defaultBotId: input.defaultBotId ?? input.botIds[0] ?? "default",
    createdAt: now,
    updatedAt: now,
  };
}

export function applyGroupInput(
  group: BotGroupItem,
  input: ReturnType<typeof readGroupInput>,
  now: number = Date.now(),
): void {
  group.name = input.name;
  group.description = input.description;
  group.botIds = [...input.botIds];
  group.defaultBotId = input.defaultBotId ?? input.botIds[0] ?? "default";
  group.updatedAt = now;
}

/**
 * Resolve a leading `@name` to a member.
 *
 * Returns the winning bot and the message with the mention stripped, so the
 * selected bot does not see its own name as part of the request. Only a name at
 * the start of the message is a routing instruction; an `@` inside a sentence
 * ("email me at @work") must not silently retarget the turn. The longest match
 * wins, so group names that share a prefix cannot steal each other's turns.
 */
export function routeMention(
  text: string,
  members: Array<Pick<BotGroupItem, "id"> & { name: string }>,
): { botId: string; text: string } | undefined {
  const trimmed = text.trimStart();
  if (!trimmed.startsWith("@")) return undefined;
  const ordered = [...members].sort((a, b) => b.name.length - a.name.length);
  for (const member of ordered) {
    const prefix = `@${member.name}`;
    if (trimmed.length < prefix.length) continue;
    if (trimmed.slice(0, prefix.length).toLowerCase() !== prefix.toLowerCase()) continue;
    const rest = trimmed.slice(prefix.length);
    // `@Sam` must not match inside `@Samuel`; a following name character means
    // this is a different member's mention.
    if (rest.length > 0 && /[A-Za-z0-9_\u4e00-\u9fff]/.test(rest[0] ?? "")) continue;
    return { botId: member.id, text: rest.replace(/^[\s,，:：]+/, "").trim() };
  }
  return undefined;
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
