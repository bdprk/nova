/**
 * End-to-end message feedback test.
 *
 * A real server, a scripted provider and a real local sink. The test covers the
 * three contracts that make a vote usable later: it must target a committed
 * assistant entry, a retry with the same request id must not create a second
 * row, and an update must carry the version it read. It also checks that the
 * sink receives identifiers and a score, never the message text.
 */
import { createServer } from "node:http";
import { createNovaHarness } from "./lib/nova-harness.mjs";

function frame(payload) {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

const base = { id: "chatcmpl-feedback", object: "chat.completion.chunk", created: 0, model: "feedback-model" };
const provider = createServer((req, res) => {
  req.on("data", () => {});
  req.on("end", () => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(frame({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "The answer is forty-two." }, finish_reason: null }] }));
    res.write(frame({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
    res.write(frame({ ...base, choices: [], usage: { prompt_tokens: 4, completion_tokens: 5, total_tokens: 9 } }));
    res.end("data: [DONE]\n\n");
  });
});
await new Promise((resolve) => provider.listen(0, "127.0.0.1", resolve));
const providerPort = provider.address().port;

const received = [];
const sink = createServer((req, res) => {
  let raw = "";
  req.on("data", (chunk) => (raw += chunk));
  req.on("end", () => {
    received.push({ headers: req.headers, body: JSON.parse(raw) });
    res.writeHead(202, { "content-type": "application/json" });
    res.end('{"ok":true}');
  });
});
await new Promise((resolve) => sink.listen(0, "127.0.0.1", resolve));
const sinkPort = sink.address().port;

const h = await createNovaHarness({
  prefix: "nova-feedback",
  env: {
    NOVA_PROVIDER: "openai",
    NOVA_MODEL: "feedback-model",
    NOVA_BASE_URL: `http://127.0.0.1:${providerPort}/v1`,
    NOVA_API_KEY: "feedback-key",
    NOVA_FEEDBACK_EXPORT_URL: `http://127.0.0.1:${sinkPort}/feedback`,
    NOVA_FEEDBACK_EXPORT_TOKEN: "sink-token",
    NOVA_FEEDBACK_EXPORT_TIMEOUT_MS: "2000",
  },
});
const { check } = h;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(fn, label, attempts = 60) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    let value;
    try {
      value = await fn();
    } catch {
      value = undefined;
    }
    if (value) return value;
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${label}`);
}

try {
  await h.start();
  const owner = h.newSession();
  const registered = await owner.call("/api/auth/register", {
    method: "POST",
    body: JSON.stringify({ username: "feedback-owner", password: "feedback-password" }),
  });
  check("the owner registers", registered.status, 201);
  const csrf = registered.body?.csrf;

  const chat = await owner.call("/api/conversations", {
    method: "POST",
    csrf,
    body: JSON.stringify({ title: "feedback fixture" }),
  });
  check("a conversation opens", chat.status, 201);
  const conversationId = chat.body?.conversation?.id;

  const asked = await owner.call(`/api/conversations/${encodeURIComponent(conversationId)}/ask`, {
    method: "POST",
    csrf,
    body: JSON.stringify({ text: "What is the answer?", timeoutMs: 30_000 }),
  });
  check("the provider answers", asked.status, 200);

  const page = await owner.call(`/api/conversations/${encodeURIComponent(conversationId)}/messages?limit=20`);
  const entries = page.body?.entries ?? [];
  const assistant = entries.find((entry) => entry.kind === "pi.assistant" && entry.model?.[0]?.content);
  const user = entries.find((entry) => entry.kind === "pi.user");
  check("the assistant message is committed", Boolean(assistant), true);
  check("the user message is committed", Boolean(user), true);

  const before = await owner.call(`/api/conversations/${encodeURIComponent(conversationId)}/feedback`);
  check("feedback starts empty", (before.body?.items ?? []).length, 0);

  const first = await owner.call(
    `/api/conversations/${encodeURIComponent(conversationId)}/messages/${assistant.id}/feedback`,
    {
      method: "PUT",
      csrf,
      body: JSON.stringify({ value: "helpful", requestId: "request-one", expectedVersion: 0 }),
    },
  );
  check("the first vote is accepted", first.status, 200);
  check("the first vote starts at version 1", first.body?.feedback?.version, 1);
  check("the vote carries a local trace id", /^[a-f0-9]{32}$/.test(first.body?.feedback?.traceId || ""), true);
  check(
    "the vote records the generation task when the runtime has one",
    assistant.byTaskId === undefined ? true : first.body?.feedback?.generationTaskId === String(assistant.byTaskId),
    true,
  );

  const retried = await owner.call(
    `/api/conversations/${encodeURIComponent(conversationId)}/messages/${assistant.id}/feedback`,
    {
      method: "PUT",
      csrf,
      body: JSON.stringify({ value: "helpful", requestId: "request-one", expectedVersion: 0 }),
    },
  );
  check("an identical retry returns the original row", retried.body?.feedback?.id, first.body?.feedback?.id);
  check("an identical retry does not bump the version", retried.body?.feedback?.version, 1);

  const reused = await owner.call(
    `/api/conversations/${encodeURIComponent(conversationId)}/messages/${assistant.id}/feedback`,
    {
      method: "PUT",
      csrf,
      body: JSON.stringify({ value: "not_helpful", requestId: "request-one", expectedVersion: 1 }),
    },
  );
  check("a request id cannot change its value", reused.status, 409);

  const changed = await owner.call(
    `/api/conversations/${encodeURIComponent(conversationId)}/messages/${assistant.id}/feedback`,
    {
      method: "PUT",
      csrf,
      body: JSON.stringify({ value: "not_helpful", requestId: "request-two", expectedVersion: 1 }),
    },
  );
  check("a changed vote is accepted", changed.status, 200);
  check("a changed vote bumps the version", changed.body?.feedback?.version, 2);

  const stale = await owner.call(
    `/api/conversations/${encodeURIComponent(conversationId)}/messages/${assistant.id}/feedback`,
    {
      method: "PUT",
      csrf,
      body: JSON.stringify({ value: "helpful", requestId: "request-three", expectedVersion: 0 }),
    },
  );
  check("a stale version is rejected", stale.status, 409);

  const wrongTarget = await owner.call(
    `/api/conversations/${encodeURIComponent(conversationId)}/messages/${user.id}/feedback`,
    {
      method: "PUT",
      csrf,
      body: JSON.stringify({ value: "helpful", requestId: "request-user", expectedVersion: 0 }),
    },
  );
  check("feedback targets an assistant message", wrongTarget.status, 400);

  const listed = await owner.call(`/api/conversations/${encodeURIComponent(conversationId)}/feedback`);
  check("one row represents both votes", (listed.body?.items ?? []).length, 1);
  check("the list carries the latest value", listed.body?.items?.[0]?.value, "not_helpful");

  const exported = await owner.call("/api/feedback/export");
  check("the export contains the row", (exported.body?.items ?? []).length, 1);
  check("the export omits prompt and answer text", JSON.stringify(exported.body).includes("forty-two"), false);

  const delivered = await waitFor(
    () => received.find((entry) => entry.body.version === 2),
    "the sink to receive the updated vote",
  );
  check("the sink receives the trace id", delivered.body.traceId, changed.body?.feedback?.traceId);
  check("the sink receives a numeric score", delivered.body.score, 0);
  check("the sink receives no message text", JSON.stringify(delivered.body).includes("forty-two"), false);
  check("the sink gets a bearer token", delivered.headers.authorization, "Bearer sink-token");
  check(
    "the idempotency key names the vote and version",
    delivered.headers["idempotency-key"],
    `${changed.body?.feedback?.id}:2`,
  );

  const counts = await waitFor(
    () => owner.call("/api/feedback").then((response) => {
      const value = response.body?.counts;
      return value?.sent === 1 && value?.enabled === true ? value : undefined;
    }),
    "the exported count",
  );
  check("the account reports the export as sent", counts.sent, 1);

  const other = h.newSession();
  const otherReg = await other.call("/api/auth/register", {
    method: "POST",
    body: JSON.stringify({ username: "feedback-other", password: "feedback-password" }),
  });
  check("a second account registers", otherReg.status, 201);
  const otherFeedback = await other.call("/api/feedback");
  check("feedback is isolated to the account", (otherFeedback.body?.items ?? []).length, 0);
  const otherChat = await other.call(`/api/conversations/${encodeURIComponent(conversationId)}/feedback`);
  check("another account cannot reach the conversation", otherChat.status, 404);
} catch (error) {
  console.error("feedback test failed:", error);
  console.error(h.log.text.slice(-3000));
  h.results.push({ name: "test run", ok: false });
} finally {
  provider.close();
  sink.close();
  await h.stop();
}