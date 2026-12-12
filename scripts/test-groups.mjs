/**
 * End-to-end group-chat test.
 *
 * Boots a real server against a scripted OpenAI-compatible provider, creates
 * two bots and a group, then asks the group a question with `@name`. The fake
 * provider records the messages it receives, which is the only way to prove
 * the mention selected the right speaker and was actually stripped from the
 * prompt rather than merely hidden in the UI.
 */
import { createServer } from "node:http";
import { createNovaHarness } from "./lib/nova-harness.mjs";

const seen = [];

function sseCompletion(content) {
  const base = { id: "chatcmpl-test", object: "chat.completion.chunk", created: 0, model: "test-model" };
  const chunks = [
    { ...base, choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }] },
    { ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
    { ...base, choices: [], usage: { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 } },
  ];
  return `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`;
}

const provider = createServer((req, res) => {
  let raw = "";
  req.on("data", (chunk) => (raw += chunk));
  req.on("end", () => {
    seen.push({ url: req.url, body: raw });
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(sseCompletion("ack"));
  });
});
await new Promise((resolve) => provider.listen(0, "127.0.0.1", resolve));
const providerPort = provider.address().port;

const h = await createNovaHarness({
  prefix: "nova-groups",
  env: {
    NOVA_PROVIDER: "openai",
    NOVA_MODEL: "test-model",
    NOVA_BASE_URL: `http://127.0.0.1:${providerPort}/v1`,
    NOVA_API_KEY: "test-key",
  },
});
const { check, call } = h;

/** Flatten the serialized request so prompt assertions stay provider-agnostic. */
function promptText(request) {
  return String(request?.body ?? "");
}

try {
  await h.start();

  const owner = h.newSession();
  const registered = await owner.call("/api/auth/register", {
    method: "POST",
    body: JSON.stringify({ username: "owner", password: "{{SECRET_grp7a2kd}}" }),
  });
  check("owner registers", registered.status, 201);
  const csrf = registered.body?.csrf;

  await owner.call("/api/admin/model", {
    method: "PUT",
    csrf,
    body: JSON.stringify({ provider: "openai", model: "test-model", baseUrl: `http://127.0.0.1:${providerPort}/v1`, apiKey: "test-key" }),
  });

  const sable = await owner.call( "/api/bots", {
    method: "POST",
    csrf,
    body: JSON.stringify({
      name: "Sable",
      identity: "You are Sable, the editor.",
      color: "#7c3aed",
      delegate: true,
    }),
  });
  const atlas = await owner.call( "/api/bots", {
    method: "POST",
    csrf,
    body: JSON.stringify({
      name: "Atlas",
      identity: "You are Atlas, the operator.",
      color: "#0f766e",
    }),
  });
  check("two bots are created", [sable.status, atlas.status].join(","), "201,201");
  const sableId = sable.body?.bot?.id;
  const atlasId = atlas.body?.bot?.id;

  const group = await owner.call( "/api/groups", {
    method: "POST",
    csrf,
    body: JSON.stringify({ name: "Desk", botIds: [sableId, atlasId], defaultBotId: sableId }),
  });
  check("the group is created", group.status, 201);
  const groupId = group.body?.group?.id;

  const chat = await owner.call( "/api/conversations", {
    method: "POST",
    csrf,
    body: JSON.stringify({ title: "Desk" }),
  });
  const conversationId = chat.body?.conversation?.id;
  const bound = await owner.call( `/api/conversations/${conversationId}/group`, {
    method: "PUT",
    csrf,
    body: JSON.stringify({ groupId }),
  });
  check("the chat is bound to the group", bound.status, 200);
  check("the default speaker is the group default", bound.body?.bot?.name, "Sable");
  const groupDir = await owner.call( `/api/workspace?path=groups/${groupId}`);
  check("the group workspace folder exists", groupDir.status, 200);

  const noMention = await owner.call( `/api/conversations/${conversationId}/ask`, {
    method: "POST",
    csrf,
    body: JSON.stringify({ text: "  plain question", timeoutMs: 30_000 }),
  });
  check("the default speaker answers", noMention.status, 200);
  const hostPrompt = promptText(seen.at(-1));
check("the default speaker is still Sable", hostPrompt.includes("Sable"), true);
check("the default speaker is the host", hostPrompt.includes("You are the host of this group"), true);
check("the host is told to use ask_bot", hostPrompt.includes("ask_bot"), true);
check("the host sees the group workspace", hostPrompt.includes(`workspace/groups/${groupId}/`), true);

  const mentioned = await owner.call( `/api/conversations/${conversationId}/ask`, {
    method: "POST",
    csrf,
    body: JSON.stringify({ text: "@Atlas ship the checklist", timeoutMs: 30_000 }),
  });
  check("the mentioned speaker answers", mentioned.status, 200);
  const lastPrompt = promptText(seen.at(-1));
  check("the mention selected Atlas", /speaking as Atlas/.test(lastPrompt), true);
  check("the group roster is in the prompt", lastPrompt.includes("Members:"), true);
  check("the mention text reached the model", lastPrompt.includes("ship the checklist"), true);
  check("the mention prefix was stripped", /@Atlas/.test(lastPrompt), false);

  const summary = await owner.call( `/api/conversations/${conversationId}/messages?limit=80`);
  const textOf = (content) =>
    typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content.map((part) => part?.text ?? "").join("")
        : "";
  const userTexts = (summary.body?.entries ?? [])
    .filter((entry) => entry.kind === "pi.user")
    .map((entry) => textOf(entry.model?.[0]?.content));
  check("the transcript stores the stripped text", userTexts.some((text) => text === "ship the checklist"), true);
  check("the transcript keeps the routing fact", summary.body?.conversation?.group?.name, "Desk");
  const speakerNames = (summary.body?.entries ?? [])
    .filter((entry) => entry.kind === "app.speaker")
    .map((entry) => entry.data?.name);
  check("the transcript records who held the floor", speakerNames.includes("Atlas") && speakerNames.includes("Sable"), true);

  const switched = await owner.call( `/api/conversations/${conversationId}/messages?limit=1`);
  check("the active speaker persisted", switched.body?.conversation?.bot?.name, "Atlas");

  // Without a mention the floor returns to the host: the person should not have
  // to name the coordinator after every delegated task.
  const backToHost = await owner.call( `/api/conversations/${conversationId}/ask`, {
    method: "POST",
    csrf,
    body: JSON.stringify({ text: "summarise what the group found", timeoutMs: 30_000 }),
  });
  check("an unmentioned group turn answers", backToHost.status, 200);
  check("an unmentioned turn returns to the host", /speaking as Sable/.test(promptText(seen.at(-1))), true);
  const hosted = await owner.call( `/api/conversations/${conversationId}/messages?limit=1`);
  check("the topbar speaker returns to the host", hosted.body?.conversation?.bot?.name, "Sable");

  // Deleting a member must repair the roster rather than leave a dangling id.
  const removed = await owner.call( `/api/bots/${encodeURIComponent(atlasId)}`, {
    method: "DELETE",
    csrf,
  });
  check("a group member can be deleted", removed.status, 200);
  const afterDelete = await owner.call( `/api/groups`);
  const desk = (afterDelete.body?.groups ?? []).find((entry) => entry.id === groupId);
  check("the deleted bot leaves the roster", desk?.botIds?.length, 1);
  check("the default speaker is repaired", desk?.defaultBotId, sableId);
  const rebound = await owner.call( `/api/conversations/${conversationId}/messages?limit=1`);
  check("the chat still resolves its group", rebound.body?.conversation?.group?.memberCount, 1);

  const outsider = h.newSession();
  await outsider.call("/api/auth/register", {
    method: "POST",
    body: JSON.stringify({ username: "outsider", password: "{{SECRET_grp7a2kd}}" }),
  });
  const stolen = await outsider.call(`/api/conversations/${conversationId}/group`, {
    method: "PUT",
    csrf: (await outsider.call("/api/auth/me")).body?.csrf,
    body: JSON.stringify({ groupId }),
  });
  check("another account cannot bind to this group", stolen.status, 404);

  // A group whose last member is deleted is removed, and any chat bound to it
  // stops claiming to be a group instead of pointing at a ghost.
  const orphan = await owner.call( "/api/groups", {
    method: "POST",
    csrf,
    body: JSON.stringify({ name: "Solo", botIds: [sableId] }),
  });
  const orphanId = orphan.body?.group?.id;
  const orphanChat = await owner.call( "/api/conversations", {
    method: "POST",
    csrf,
    body: JSON.stringify({ title: "Solo" }),
  });
  const orphanConversation = orphanChat.body?.conversation?.id;
  await owner.call( `/api/conversations/${orphanConversation}/group`, {
    method: "PUT",
    csrf,
    body: JSON.stringify({ groupId: orphanId }),
  });
  await owner.call( `/api/bots/${encodeURIComponent(sableId)}`, { method: "DELETE", csrf });
  const groupsAfter = await owner.call( "/api/groups");
  check("an emptied group is removed", (groupsAfter.body?.groups ?? []).some((entry) => entry.id === orphanId), false);
  const orphanAfter = await owner.call( `/api/conversations/${orphanConversation}/messages?limit=1`);
  check("the chat is no longer a group", Boolean(orphanAfter.body?.conversation?.group), false);
} catch (error) {
  console.error("Group test failed:", error.message);
  console.error(h.log.text.slice(-2000));
  process.exitCode = 1;
} finally {
  provider.close();
  await h.stop();
}
