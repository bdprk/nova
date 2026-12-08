import assert from "node:assert/strict";
import { test } from "node:test";
import { HttpError } from "../http.ts";
import { applyGroupInput, MAX_GROUP_MEMBERS, newGroup, readGroupInput, routeMention } from "./group-store.ts";

const member = (id: string, name: string) => ({ id, name });

test("a group needs at least one bot", () => {
  assert.throws(() => readGroupInput({ name: "Writers", botIds: [] }), HttpError);
  assert.throws(() => readGroupInput({ name: "Writers" }), HttpError);
});

test("duplicate members are removed and the default must be a member", () => {
  const input = readGroupInput({ name: "Writers", botIds: ["a", "a", "b"], defaultBotId: "b" });
  assert.deepEqual(input.botIds, ["a", "b"]);
  assert.equal(input.defaultBotId, "b");
  assert.throws(() => readGroupInput({ name: "Writers", botIds: ["a"], defaultBotId: "z" }), HttpError);
});

test("a group is capped so the roster stays readable", () => {
  const tooMany = Array.from({ length: MAX_GROUP_MEMBERS + 1 }, (_, index) => `b${index}`);
  assert.throws(() => readGroupInput({ name: "Writers", botIds: tooMany }), HttpError);
});

test("a new group falls back to its first member as speaker", () => {
  const group = newGroup(readGroupInput({ name: "Writers", botIds: ["a", "b"] }), 1_000);
  assert.equal(group.defaultBotId, "a");
  assert.equal(group.createdAt, 1_000);
  assert.deepEqual(group.botIds, ["a", "b"]);
});

test("updating a group replaces the roster without mutating the input", () => {
  const group = newGroup(readGroupInput({ name: "Writers", botIds: ["a"] }), 1_000);
  const input = readGroupInput({ name: "Editors", botIds: ["b"], defaultBotId: "b" });
  applyGroupInput(group, input, 2_000);
  assert.equal(group.name, "Editors");
  assert.deepEqual(group.botIds, ["b"]);
  assert.equal(group.defaultBotId, "b");
  assert.equal(group.updatedAt, 2_000);
  assert.deepEqual(input.botIds, ["b"]);
});

test("a leading mention selects the member and strips the name", () => {
  const routed = routeMention("@Sable please tighten the intro", [member("s", "Sable"), member("a", "Atlas")]);
  assert.deepEqual(routed, { botId: "s", text: "please tighten the intro" });
});

test("mentions are case-insensitive and survive Chinese text", () => {
  assert.equal(routeMention("@sable 帮我改一下", [member("s", "Sable")])?.botId, "s");
  assert.equal(routeMention("@小北：看一下这个", [member("b", "小北")])?.text, "看一下这个");
});

test("the longest name wins when two members share a prefix", () => {
  const routed = routeMention("@Samuel, review this", [member("s", "Sam"), member("m", "Samuel")]);
  assert.equal(routed?.botId, "m");
});

test("a mention inside a sentence does not retarget the turn", () => {
  assert.equal(routeMention("mail @Sable later", [member("s", "Sable")]), undefined);
});

test("an unknown name is left for the default speaker", () => {
  const routed = routeMention("@Nobody hello", [member("s", "Sable")]);
  assert.equal(routed, undefined);
});

test("a name that is a prefix of a longer word does not match", () => {
  assert.equal(routeMention("@Sablex hello", [member("s", "Sable")]), undefined);
});
