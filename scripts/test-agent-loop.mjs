/**
 * End-to-end agent loop test with a stub model.
 *
 * Every other test stops at durable state writes. This one drives the real
 * harness end to end: a local OpenAI-compatible server streams a tool call
 * (`remember`) and then a final answer, and the test asserts that nova's own
 * memory tool actually wrote the fact. No provider key is needed, so the loop
 * can be verified on a fresh box, and a regression in the tool-call path (or in
 * streaming) fails here rather than in production.
 */
import { createServer } from "node:http";
import { createNovaHarness, freePort } from "./lib/nova-harness.mjs";

const MEMORY_TEXT = "The user still deploys to a VPS on Fridays.";
const modelPort = await freePort();
const password = "{{SECRET_loop7pw3x}}";

function frame(payload) {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

/**
 * The stub answers the first turn with a `remember` tool call and every later
 * turn with plain text, which is the shape a real provider produces for a
 * tool-using assistant.
 */
function startModel() {
  let turns = 0;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      turns += 1;
      res.writeHead(200, { "content-type": "text/event-stream" });
      const id = `chatcmpl-stub-${turns}`;
      const created = Math.floor(Date.now() / 1000);
      res.write(
        frame({
          id,
          object: "chat.completion.chunk",
          created,
          model: "stub-model",
          choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }],
        }),
      );
      if (turns === 1) {
        res.write(
          frame({
            id,
            object: "chat.completion.chunk",
            created,
            model: "stub-model",
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_remember_1",
                      type: "function",
                      function: { name: "remember", arguments: "" },
                    },
                  ],
                },
                finish_reason: null,
              },
            ],
          }),
        );
        res.write(
          frame({
            id,
            object: "chat.completion.chunk",
            created,
            model: "stub-model",
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      function: {
                        arguments: JSON.stringify({ text: MEMORY_TEXT, kind: "fact", tags: ["deploy"] }),
                      },
                    },
                  ],
                },
                finish_reason: null,
              },
            ],
          }),
        );
        res.write(
          frame({
            id,
            object: "chat.completion.chunk",
            created,
            model: "stub-model",
            choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
          }),
        );
      } else {
        const text = turns === 2 ? "Saved." : "Done.";
        res.write(
          frame({
            id,
            object: "chat.completion.chunk",
            created,
            model: "stub-model",
            choices: [{ index: 0, delta: { content: text }, finish_reason: null }],
          }),
        );
        res.write(
          frame({
            id,
            object: "chat.completion.chunk",
            created,
            model: "stub-model",
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          }),
        );
      }
      res.write(
        frame({
          id,
          object: "chat.completion.chunk",
          created,
          model: "stub-model",
          choices: [],
          usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 },
        }),
      );
      res.end("data: [DONE]\n\n");
    });
  });
  return new Promise((resolve) => server.listen(modelPort, "127.0.0.1", () => resolve(server)));
}


const model = await startModel();
const h = await createNovaHarness({
  prefix: "nova-loop",
  env: {
    NOVA_MEMORY_VECTORS: "lexical",
    NOVA_PROVIDER: "openai",
    NOVA_MODEL: "stub-model",
    NOVA_BASE_URL: `http://127.0.0.1:${modelPort}/v1`,
    NOVA_API_KEY: "{{SECRET_stub2n8q}}",
  },
});
const { check, call } = h;

try {
  await h.start();

  const reg = await call("/api/auth/register", {
    method: "POST",
    body: JSON.stringify({ username: "admin", password }),
  });
  check("the first account registers as admin", reg.body?.user?.role, "admin");
  const csrf = reg.body?.csrf;

  const boot = await call("/api/bootstrap", {}, csrf);
  check("bootstrap sees the configured model", boot.body?.health?.model, "stub-model");

  const created = await call(
    "/api/conversations",
    { method: "POST", body: JSON.stringify({ title: "agent loop" }) },
    csrf,
  );
  const conversationId = created.body?.conversation?.id;
  check("a conversation is created", typeof conversationId, "string");

  const asked = await call(
    `/api/conversations/${encodeURIComponent(conversationId)}/ask`,
    { method: "POST", body: JSON.stringify({ text: "Remember where I deploy.", timeoutMs: 60_000 }) },
    csrf,
  );
  check("the turn is answered", asked.body?.status ?? asked.body?.reason, "done");

  // A memory the agent writes is a proposal, not knowledge: it lands pending and
  // is invisible to the list and to recall until the owner accepts it. That is
  // the memory-inbox boundary, so this asserts both halves of it.
  const memory = await call("/api/memory", {}, csrf);
  const listed = (memory.body?.items ?? []).find?.((item) => item.text === MEMORY_TEXT);
  check("the agent's memory is not knowledge yet", Boolean(listed), false);
  const proposal = (memory.body?.pending ?? []).find((item) => item.text === MEMORY_TEXT);
  check("the model's remember call proposed a memory", Boolean(proposal), true);
  check("the proposal is pending in the store", memory.body?.stats?.pending >= 1, true);

  const accepted = await call(`/api/memory/${encodeURIComponent(proposal.id)}/accept`, { method: "POST" }, csrf);
  check("the proposal can be accepted", accepted.body?.status, "accepted");

  const afterAccept = await call("/api/memory", {}, csrf);
  const saved = (afterAccept.body?.items ?? []).find((item) => item.text === MEMORY_TEXT);
  check("an accepted memory becomes knowledge", Boolean(saved), true);
  check("the memory keeps its tag", saved?.tags ?? [], ["deploy"]);
  check("accepting leaves no pending copy", (afterAccept.body?.pending ?? []).some((item) => item.text === MEMORY_TEXT), false);

  const page = await call(
    `/api/conversations/${encodeURIComponent(conversationId)}/messages?limit=50`,
    {},
    csrf,
  );
  const roles = (page.body?.entries ?? []).map((entry) => entry.model?.[0]?.role).filter(Boolean);
  check("the transcript has a user turn", roles.includes("user"), true);
  check("the transcript has an assistant turn", roles.includes("assistant"), true);

  // The usage ledger is charged by the afterRun hook, not by the submit path, so
  // this asserts the durable task actually ran end to end.
  const usage = await call("/api/usage", {}, csrf);
  const ledger = usage.body?.ledger;
  check("the run is charged to the ledger", (ledger?.recent ?? []).length >= 1, true);
  const charged = (ledger?.recent ?? [])[0] ?? {};
  check("the charge names the conversation", charged.conversationId, String(conversationId));
  check("a typed turn is charged to chat", charged.source, "chat");
  check("the charge counts model calls", charged.calls >= 1, true);
  check("the charge records tokens", charged.totalTokens > 0, true);
  check("the charge names the model", charged.modelId, "stub-model");
  check("the summary sums the same tokens", ledger?.totals?.totalTokens, charged.totalTokens);
} catch (error) {
  console.error("FATAL", error);
  console.error(h.log.text.slice(-2500));
  process.exitCode = 1;
} finally {
  model.close();
  await h.stop();
}
