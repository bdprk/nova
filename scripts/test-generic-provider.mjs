#!/usr/bin/env node
/**
 * A normal OpenAI-compatible provider works without Magpie.
 *
 * The app boots with no model, the operator saves a custom provider id + base
 * URL + key through the same admin API the settings panel uses, and a turn
 * reaches that endpoint. This is the "bring your own API" path.
 */
import { createServer } from "node:http";
import { createNovaHarness, freePort } from "./lib/nova-harness.mjs";

function frame(payload) {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

const base = { id: "chatcmpl-generic", object: "chat.completion.chunk", created: 0, model: "generic-model" };
const provider = createServer((req, res) => {
  let raw = "";
  req.on("data", (chunk) => (raw += chunk));
  req.on("end", () => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(frame({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "generic provider ok" }, finish_reason: null }] }));
    res.write(frame({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
    res.write(frame({ ...base, choices: [], usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 } }));
    res.end("data: [DONE]\n\n");
  });
});
await new Promise((resolve) => provider.listen(0, "127.0.0.1", resolve));
const providerPort = provider.address().port;

const h = await createNovaHarness({
  prefix: "nova-generic",
  env: { NOVA_ALLOW_PRIVATE_FETCH: "true" },
});
const { check } = h;

try {
  await h.start();
  const owner = h.newSession();
  const registered = await owner.call("/api/auth/register", {
    method: "POST",
    body: JSON.stringify({ username: "owner", password: "{{SECRET_generic7}}" }),
  });
  check("the account registers", registered.status, 201);
  const csrf = registered.body?.csrf;

  const saved = await owner.call("/api/admin/model", {
    method: "PUT",
    csrf,
    body: JSON.stringify({
      provider: "openai",
      model: "generic-model",
      baseUrl: `http://127.0.0.1:${providerPort}/v1`,
      apiKey: "{{SECRET_genericapi}}",
    }),
  });
  check("a custom OpenAI-compatible endpoint saves", saved.status, 200);

  const chat = await owner.call("/api/conversations", {
    method: "POST",
    csrf,
    body: JSON.stringify({ title: "generic provider" }),
  });
  const conversationId = chat.body?.conversation?.id;
  check("a conversation opens", typeof conversationId, "string");

  const asked = await owner.call(`/api/conversations/${encodeURIComponent(conversationId)}/ask`, {
    method: "POST",
    csrf,
    body: JSON.stringify({ text: "hello", timeoutMs: 30_000 }),
  });
  check("the generic provider answers", asked.body?.answer, "generic provider ok");
} catch (error) {
  console.error("GENERIC PROVIDER TEST CRASHED", error);
  h.results.push({ name: "test run", ok: false });
} finally {
  provider.close();
  await h.stop();
}