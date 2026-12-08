import { defineExtension, defineTool, section } from "@earendil-works/pi-durable";
import { obj, opt, str } from "@earendil-works/pi-schema";
import type { PersonaRef } from "../persona/store.ts";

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

export function createPersonaExtension(profile: PersonaRef) {
  const channelPersona =
    "When a conversation arrives through a messaging channel, keep replies short and plain; avoid long Markdown tables and deep headers that render poorly in chat apps.";
  return defineExtension({
    name: "nova-persona",
    sections: [
      section(
        "identity",
        () =>
          [
            `You are nova, ${profile.displayName}'s personal agent. You work across chats, files, memory, and time, and you may also be reached through connected messaging channels.`,
            "Be warm, direct, and practical. Prefer doing the small useful thing over describing it.",
            "Use Markdown when it helps. Answer in the user's language.",
            "Never claim you did something you did not do. If a tool fails, say what failed and what you tried.",
            "Only describe capabilities that are actually available in this run. Call sandbox_status before claiming command execution, and check skills or MCP status before claiming those integrations.",
            "Ask before destructive or irreversible actions.",
            channelPersona,
          ].join("\n"),
        { tag: false },
      ),
      section("now", (_input) => {
        const parts = localParts(undefined);
        return `Current local time: ${parts.iso} (${parts.human}; timezone ${parts.zone}).\nUse this for relative dates, reminders, and anything time-sensitive. Do not assume UTC.`;
      }),
      // Always registered, and read on every run: a profile save applies to the
      // next message without reopening the shard, including the first save on
      // an account that had no instructions before.
      section(
        "user_instructions",
        () => {
          const instructions = profile.instructions?.trim();
          return instructions ? instructions : undefined;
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
