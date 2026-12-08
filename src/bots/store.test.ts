import assert from "node:assert/strict";
import { test } from "node:test";
import { HttpError } from "../http.ts";
import {
  applyBotInput,
  BOT_NAME_MAX,
  DEFAULT_BOT_COLORS,
  MAX_BOTS,
  defaultBot,
  newBot,
  readBotInput,
} from "./store.ts";

const valid = {
  name: "Sable",
  description: "An editor",
  identity: "You are Sable.",
  soul: "Direct.",
  agents: "Read before writing.",
  tools: "Prefer workspace tools.",
  promptMode: "append",
  color: "#7c3aed",
};

test("the default bot is named after the product, not the user", () => {
  const bot = defaultBot("Be brief.");
  assert.equal(bot.name, "nova");
  assert.equal(bot.isDefault, true);
  assert.equal(bot.agents, "Be brief.");
});

test("a valid bot keeps every reviewed profile section", () => {
  const input = readBotInput(valid);
  const bot = newBot(input, 1_000);
  assert.equal(bot.name, "Sable");
  assert.equal(bot.identity, "You are Sable.");
  assert.equal(bot.soul, "Direct.");
  assert.equal(bot.agents, "Read before writing.");
  assert.equal(bot.tools, "Prefer workspace tools.");
  assert.equal(bot.promptMode, "append");
  assert.equal(bot.color, "#7c3aed");
  assert.equal(bot.createdAt, 1_000);
});

test("a missing colour falls back to the first accent", () => {
  assert.equal(readBotInput({ ...valid, color: undefined }).color, DEFAULT_BOT_COLORS[0]);
});

test("a colour is only accepted as a flat hex value", () => {
  for (const colour of ["red", "#fff", "url(https://example.test/x.png)", "#12345g"]) {
    assert.throws(() => readBotInput({ ...valid, color: colour }), HttpError);
  }
});

test("name, description and prompts are bounded", () => {
  assert.throws(() => readBotInput({ ...valid, name: "" }), HttpError);
  assert.throws(() => readBotInput({ ...valid, name: "x".repeat(BOT_NAME_MAX + 1) }), HttpError);
  assert.throws(() => readBotInput({ ...valid, identity: "x".repeat(20_001) }), HttpError);
});

test("prompt mode only recognises replace", () => {
  assert.equal(readBotInput({ ...valid, promptMode: "replace" }).promptMode, "replace");
  assert.equal(readBotInput({ ...valid, promptMode: "typo" }).promptMode, "append");
});

test("a model override needs both halves", () => {
  assert.throws(() => readBotInput({ ...valid, provider: "openai" }), HttpError);
  assert.throws(() => readBotInput({ ...valid, modelId: "gpt" }), HttpError);
  const input = readBotInput({ ...valid, provider: "openai", modelId: "gpt" });
  assert.equal(input.provider, "openai");
  assert.equal(input.modelId, "gpt");
});

test("applying an update can clear an emoji and a model override", () => {
  const bot = newBot(readBotInput({ ...valid, avatarEmoji: "🦊", provider: "openai", modelId: "gpt" }), 1_000);
  applyBotInput(bot, readBotInput({ ...valid, avatarEmoji: "", provider: "", modelId: "" }), 2_000);
  assert.equal(bot.avatarEmoji, undefined);
  assert.equal(bot.provider, undefined);
  assert.equal(bot.modelId, undefined);
  assert.equal(bot.updatedAt, 2_000);
});

test("the fleet cap is a documented limit", () => {
  assert.equal(MAX_BOTS, 24);
});
