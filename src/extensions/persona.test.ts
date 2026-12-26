import assert from "node:assert/strict";
import { test } from "node:test";
import type { Context } from "@earendil-works/chord/context";
import { createClockExtension, createPersonaExtension } from "./persona.ts";

type Doc = { items: Array<Record<string, unknown>> };

/**
 * The extension only needs a `read.snapshot(doc)` that returns the bot and the
 * binding. The section list is private to the extension, so this reaches it the
 * same way the harness does instead of exporting test-only seams.
 */
function sectionsOf(extension: unknown): Array<{ key: string; render: Function }> {
  const value = extension as { sections: Array<{ key: string; render: Function }> };
  assert.ok(Array.isArray(value.sections), "extension exposes ordered sections");
  return value.sections;
}

function inputFor(bot: Record<string, unknown> | undefined, bound = true, group?: { group: Record<string, unknown>; bots: Array<Record<string, unknown>> }) {
  const bindingDoc: Doc = { items: bound && bot ? [{ conversationId: "42", botId: bot.id }] : [] };
  const groupsDoc: Doc = { items: group ? [group.group] : [] };
  const groupBindingDoc: Doc = { items: group ? [{ conversationId: "42", groupId: group.group.id }] : [] };
  const allBots: Doc = { items: group ? group.bots : bot ? [bot] : [] };
  return {
    conversationId: "42",
    read: {
      async snapshot(doc: { definition: { kind: string } }) {
        switch (doc.definition.kind) {
          case "nova.bots":
            return allBots;
          case "nova.bot-groups":
            return groupsDoc;
          case "nova.bot-group-bindings":
            return groupBindingDoc;
          default:
            return bindingDoc;
        }
      },
    },
  } as never;
}

const context = {} as Context;

test("a replace-mode bot drops nova's built-in identity rules", async () => {
  const sections = sectionsOf(createPersonaExtension({ displayName: "Avery" }));
  const identity = sections.find((section) => section.key === "identity");
  assert.ok(identity);
  const bot = {
    id: "b1",
    name: "Sable",
    promptMode: "replace",
    identity: "",
    soul: "",
    agents: "",
    tools: "",
  };
  assert.equal(await identity.render(inputFor(bot), context), "");
});

test("an append-mode bot keeps the safety rules", async () => {
  const sections = sectionsOf(createPersonaExtension({ displayName: "Avery" }));
  const identity = sections.find((section) => section.key === "identity");
  const bot = {
    id: "b1",
    name: "Sable",
    promptMode: "append",
    identity: "",
    soul: "",
    agents: "",
    tools: "",
  };
  const text = (await identity?.render(inputFor(bot), context)) as string;
  assert.match(text, /You are Sable/);
  assert.match(text, /Never claim you did something you did not do/);
  assert.match(text, /Ask before destructive or irreversible actions/);
});

test("the profile blocks render in identity, soul, agents, tools order", async () => {
  const sections = sectionsOf(createPersonaExtension({ displayName: "Avery" }));
  const profile = sections.find((section) => section.key === "bot_profile");
  assert.ok(profile);
  const bot = {
    id: "b1",
    name: "Sable",
    promptMode: "append",
    identity: "IDENTITY TEXT",
    soul: "SOUL TEXT",
    agents: "AGENTS TEXT",
    tools: "TOOLS TEXT",
  };
  const text = await profile.render(inputFor(bot), context);
  assert.equal(
    text,
    "## IDENTITY\nIDENTITY TEXT\n\n## SOUL\nSOUL TEXT\n\n## AGENTS\nAGENTS TEXT\n\n## TOOLS\nTOOLS TEXT",
  );
});

test("an unbound conversation has no profile block", async () => {
  const sections = sectionsOf(createPersonaExtension({ displayName: "Avery" }));
  const profile = sections.find((section) => section.key === "bot_profile");
  const bot = { id: "b1", name: "Sable", promptMode: "append" };
  assert.equal(await profile?.render(inputFor(bot, false), context), undefined);
});

test("a group chat lists the roster and names the current speaker", async () => {
  const sections = sectionsOf(createPersonaExtension({ displayName: "Avery" }));
  const groupSection = sections.find((section) => section.key === "group");
  assert.ok(groupSection);
  const speaker = { id: "b1", name: "Sable", description: "editor", promptMode: "append" };
  const other = { id: "b2", name: "Atlas", description: "ops", promptMode: "append" };
  const text = (await groupSection.render(
    inputFor(speaker, true, {
      group: { id: "g1", name: "Desk", botIds: ["b1", "b2"], defaultBotId: "b1" },
      bots: [speaker, other],
    }),
    context,
  )) as string;
  assert.match(text, /group "Desk"/);
  assert.match(text, /speaking as Sable/);
  assert.match(text, /- Sable \(you\): editor/);
  assert.match(text, /- Atlas: ops/);
  assert.match(text, /starting a message with `@name`/);
});

test("a single-bot conversation has no group section", async () => {
  const sections = sectionsOf(createPersonaExtension({ displayName: "Avery" }));
  const groupSection = sections.find((section) => section.key === "group");
  const bot = { id: "b1", name: "Sable", promptMode: "append" };
  assert.equal(await groupSection?.render(inputFor(bot), context), undefined);
});

test("the wall clock lives in its own tail extension, not the persona prefix", async () => {
  const persona = sectionsOf(createPersonaExtension({ displayName: "Avery" }));
  assert.equal(persona.some((section) => section.key === "now"), false);
  const clock = sectionsOf(createClockExtension());
  const now = clock.find((section) => section.key === "now");
  assert.ok(now);
  const text = (await now.render(inputFor(undefined), context)) as string;
  assert.match(text, /Current local date: \d{4}-\d{2}-\d{2} \(timezone /);
  assert.doesNotMatch(text, /\d{2}:\d{2}/);
  assert.match(text, /current_time/);
});
