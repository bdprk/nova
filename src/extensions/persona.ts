import { defineExtension, defineTool, section, type PromptInput } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import { obj, opt, str } from "@earendil-works/pi-schema";
import type { PersonaRef } from "../persona/store.ts";
import {
  BotsDoc,
  BotBindingsDoc,
  BotGroupsDoc,
  BotGroupBindingsDoc,
  type BotItem,
} from "../docs.ts";

/**
 * Resolves the bot bound to a conversation, if any.
 *
 * The lookup runs inside the prompt render, so switching a conversation's bot
 * applies on the very next message without restarting the shard. Failures are
 * swallowed: a missing document must never break a turn.
 */
async function boundBot(input: PromptInput, context: Context): Promise<BotItem | undefined> {
  try {
    const bindings = await input.read.snapshot(BotBindingsDoc, context);
    const binding = bindings?.items.find((item) => item.conversationId === String(input.conversationId));
    if (!binding) return undefined;
    const bots = await input.read.snapshot(BotsDoc, context);
    const bot = bots?.items.find((item) => item.id === binding.botId);
    return bot;
  } catch {
    return undefined;
  }
}

/**
 * The roster the current conversation belongs to, if it is a group chat.
 *
 * Only names and one-line descriptions are exposed. The agent needs to know
 * who else is in the room so it can answer a question *about* the team and
 * point the person at the right member, but it does not get anyone else's
 * instructions, which would let one profile borrow another's authority.
 */
async function boundGroup(
  input: PromptInput,
  context: Context,
): Promise<{
  id: string;
  name: string;
  speaker: string;
  speakerId: string;
  defaultBotId: string;
  members: Array<{ id: string; name: string; description: string; delegate: boolean }>;
} | undefined> {
  try {
    const bindings = await input.read.snapshot(BotGroupBindingsDoc, context);
    const binding = bindings?.items.find((item) => item.conversationId === String(input.conversationId));
    if (!binding) return undefined;
    const groups = await input.read.snapshot(BotGroupsDoc, context);
    const group = groups?.items.find((item) => item.id === binding.groupId);
    if (!group) return undefined;
    const bots = await input.read.snapshot(BotsDoc, context);
    const members = group.botIds
      .map((id) => bots?.items.find((item) => item.id === id))
      .filter((bot): bot is BotItem => bot !== undefined)
      .map((bot) => ({ id: bot.id, name: bot.name, description: bot.description, delegate: bot.delegate === true }));
    const speaker = await boundBot(input, context);
    return {
      id: group.id,
      name: group.name,
      speaker: speaker?.name ?? "nova",
      speakerId: speaker?.id ?? "default",
      defaultBotId: group.defaultBotId ?? "default",
      members,
    };
  } catch {
    return undefined;
  }
}

function localParts(timeZone: string | undefined): {
  iso: string;
  human: string;
  zone: string;
  offset: string;
} {
  const now = new Date();
  const zone = timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const human = new Intl.DateTimeFormat("en-GB", {
    timeZone: zone,
    dateStyle: "full",
    timeStyle: "long",
  }).format(now);
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).formatToParts(now);
  const part = (type: string) => parts.find((entry) => entry.type === type)?.value ?? "";
  const offsetName =
    new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "longOffset" })
      .formatToParts(now)
      .find((entry) => entry.type === "timeZoneName")?.value ?? "GMT";
  const offset = offsetName.replace("GMT", "") || "+00:00";
  return {
    iso: `${part("year")}-${part("month")}-${part("day")}T${part("hour")}:${part("minute")}:${part("second")}${offset}`,
    human,
    zone,
    offset,
  };
}

export const MAX_PROFILE_BLOCK_CHARS = 4_000;
export const MAX_USER_INSTRUCTIONS_CHARS = 4_000;

export function boundPromptText(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars)}\n... [truncated at ${maxChars} characters]`;
}

export function createPersonaExtension(profile: PersonaRef) {
  const channelPersona =
    "When a conversation arrives through a messaging channel, keep replies short and plain; avoid long Markdown tables and deep headers that render poorly in chat apps.";
  return defineExtension({
    name: "nova-persona",
    sections: [
      section(
        "identity",
        async (input, context) => {
          const bot = await boundBot(input, context);
          const name = bot?.name ?? "nova";
          const base = [
            `You are ${name}, ${profile.displayName}'s personal agent. You work across chats, files, memory, and time, and you may also be reached through connected messaging channels.`,
            "Be warm, direct, and practical. Prefer doing the small useful thing over describing it.",
            "Use Markdown when it helps. Answer in the user's language.",
            "Never claim you did something you did not do. If a tool fails, say what failed and what you tried.",
            "Only describe capabilities that are actually available in this run. Call sandbox_status before claiming command execution, and check skills or MCP status before claiming those integrations.",
            "Ask before destructive or irreversible actions.",
            channelPersona,
          ];
          // A bot in `replace` mode owns its own identity and behaviour, but
          // the platform invariants above stay: a profile must not be able to
          // talk the agent out of reporting failures honestly.
          const own = bot?.promptMode === "replace" ? [] : base;
          return own.join("\n");
        },
        { tag: false },
      ),
      // Static prefix sections come first in canonical order so provider
      // prompt caching can reuse the prefix across turns. The wall clock is a
      // separate extension installed last by the host, so every section that
      // rarely changes stays ahead of it in the cacheable prefix.
      section(
        "bot_profile",
        async (input, context) => {
          const bot = await boundBot(input, context);
          if (!bot) return undefined;
          const blocks: string[] = [];
          if (bot.identity?.trim()) blocks.push(`## IDENTITY\n${boundPromptText(bot.identity, MAX_PROFILE_BLOCK_CHARS)}`);
          if (bot.soul?.trim()) blocks.push(`## SOUL\n${boundPromptText(bot.soul, MAX_PROFILE_BLOCK_CHARS)}`);
          if (bot.agents?.trim()) blocks.push(`## AGENTS\n${boundPromptText(bot.agents, MAX_PROFILE_BLOCK_CHARS)}`);
          if (bot.tools?.trim()) blocks.push(`## TOOLS\n${boundPromptText(bot.tools, MAX_PROFILE_BLOCK_CHARS)}`);
          return blocks.length > 0 ? blocks.join("\n\n") : undefined;
        },
        { tag: false },
      ),
      // Always registered, and read on every run: a profile save applies to the
      // next message without reopening the shard, including the first save on
      // an account that had no instructions before.
      section(
        "user_instructions",
        async () => {
          const account = profile.instructions?.trim();
          return account ? boundPromptText(account, MAX_USER_INSTRUCTIONS_CHARS) : undefined;
        },
        { tag: false },
      ),
      section(
        "group",
        async (input, context) => {
          const group = await boundGroup(input, context);
          if (!group || group.members.length === 0) return undefined;
          const roster = group.members
            .map((member) => {
              const self = member.name === group.speaker ? " (you)" : "";
              const receive = member.delegate ? " · can receive delegated work" : "";
              return `- ${member.name}${self}: ${member.description || "member"}${receive}`;
            })
            .join("\n");
          // "Host" is a capability, not a title: the default speaker must have
          // delegation enabled, or the prompt would promise work the tool
          // refuses to start.
          const speakerMember = group.members.find((member) => member.id === group.speakerId);
          const isHost = group.speakerId === group.defaultBotId && speakerMember?.delegate === true;
          const role = isHost
            ? [
                "You are the host of this group. Break a multi-part request into at most three subtasks.",
                "Hand each subtask to the best member with the ask_bot tool; the receiver answers in its own session and you get a summary back.",
                "Then summarise the results for the person. Never speak for the other members or invent their answers.",
                "Only ask_bot delegates work; plain text that names another member does nothing. Do not let the group become a free-running bot chat.",
              ].join("\n")
            : [
                "You are a member, not the host. Do the work you were asked for, answer concisely, and let the host assemble the final reply.",
                "Do not speak for the other members or invent what they would say. If the person would be better served by another member, say which one and why, and they can mention that name.",
              ].join("\n");
          return [
            `This conversation is the group "${group.name}". You are speaking as ${group.speaker}.`,
            "Members:",
            roster,
            "Only one member answers each turn. The person picks who answers next by starting a message with `@name`; without a mention the group's default speaker answers.",
            role,
            `Files that belong to the whole group live in workspace/groups/${group.id}/; put deliverables there so every member can read them.`,
          ].join("\n");
        },
        { tag: false },
      ),
    ],
    tools: [
      defineTool({
        name: "current_time",
        description: "Get the current date and time, optionally in another IANA timezone such as Asia/Shanghai or America/New_York.",
        parameters: obj({
          timezone: opt(str({ description: "IANA timezone name; defaults to the machine's local timezone." })),
        }),
        execute: async (args) => {
          try {
            const parts = localParts(args.timezone);
            return {
              output: [
                {
                  type: "text",
                  text: `${parts.iso}\n${parts.human}\ntimezone: ${parts.zone}`,
                },
              ],
              details: { iso: parts.iso, timezone: parts.zone },
            };
          } catch {
            return {
              isError: true,
              output: [{ type: "text", text: `Unknown timezone: ${args.timezone ?? ""}` }],
            };
          }
        },
      }),
    ],
  });
}

/**
 * The wall clock section, installed after every other extension so its
 * second-precision timestamp sits at the tail of the system prompt. Putting
 * it earlier invalidates provider prefix caches on every turn.
 */
export function createClockExtension() {
  return defineExtension({
    name: "nova-clock",
    sections: [
      section("now", () => {
        const parts = localParts(undefined);
        // Day precision: sub-day timestamps invalidate provider prompt caches
        // on every turn/minute; call current_time when exact time matters.
        const date = parts.iso.slice(0, 10);
        return `Current local date: ${date} (timezone ${parts.zone}).\nCall current_time when you need the exact time of day. Do not assume UTC.`;
      }),
    ],
  });
}
