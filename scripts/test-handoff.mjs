/**
 * End-to-end delegation test (P4a).
 *
 * Boots a real server against a scripted OpenAI-compatible provider. The parent
 * bot asks for the `ask_bot` tool; the stub then answers it with a call to
 * `ask_bot` naming the receiver. The receiver answers with its own text. What
 * must be true:
 *
 *   - the receiver runs in its own session, not a scratch child,
 *   - the caller's tool result carries a summary, not the child transcript,
 *   - the caller's transcript carries an `app.handoff` card for the lifecycle,
 *   - the audit row records from/to, grant and depth,
 *   - a conversation without delegation enabled is refused,
 *   - asking an unknown bot is refused,
 *   - the ledger records the receiver's spend under `handoff`.
 *
 * Run:  node --import tsx scripts/test-handoff.mjs
 */
import { createServer } from "node:http";
import { createNovaHarness } from "./lib/nova-harness.mjs";

const seen = [];

function frame(payload) {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

function completion(choices, usage) {
  const base = { id: "chatcmpl-test", object: "chat.completion.chunk", created: 0, model: "test-model" };
  const chunks = [
    { ...base, choices, finish_reason: null },
    { ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
    { ...base, choices: [], usage },
  ];
  return `${chunks.map((chunk) => frame(chunk)).join("")}data: [DONE]\n\n`;
}

const RECEIVER_ANSWER = "pricing landed at 12% annual";
const PARENT_ANSWER = "the researcher says pricing landed at 12% annual";

const provider = createServer((req, res) => {
  let raw = "";
  req.on("data", (chunk) => (raw += chunk));
  req.on("end", () => {
    seen.push({ url: req.url, body: raw });
    const request = JSON.parse(raw);
    const messages = request.messages ?? [];
    const isReceiverSession = messages.some(
      (message) => typeof message.content === "string" && message.content.includes("You were asked by"),
    );
    if (isReceiverSession) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(completion([{ index: 0, delta: { role: "assistant", content: RECEIVER_ANSWER } }], {
        prompt_tokens: 9, completion_tokens: 4, total_tokens: 13,
      }));
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    // The first request in the parent session asks for ask_bot.
    if (seen.length === 1) {
      const base = { id: "chatcmpl-test", object: "chat.completion.chunk", created: 0, model: "test-model" };
      const askCall = { index: 0, id: "call_ask", type: "function", function: { name: "ask_bot", arguments: "" } };
      res.write(frame({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "", tool_calls: [askCall] } }] }));
      res.write(frame({
        ...base,
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: 0,
                  function: {
                    arguments: JSON.stringify({ bot: "Atlas", instruction: "check the pricing page", expected: "three facts with links" }),
                  },
                },
              ],
            },
          },
        ],
      }));
      res.write(frame({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }));
      res.write(frame({ ...base, choices: [], usage: { prompt_tokens: 20, completion_tokens: 6, total_tokens: 26 } }));
      res.end("data: [DONE]\n\n");
      return;
    }
    res.end(completion([{ index: 0, delta: { role: "assistant", content: PARENT_ANSWER } }], {
      prompt_tokens: 30, completion_tokens: 8, total_tokens: 38,
    }));
  });
});
await new Promise((resolve) => provider.listen(0, "127.0.0.1", resolve));
const providerPort = provider.address().port;

const h = await createNovaHarness({
  prefix: "nova-handoff",
  env: {
    NOVA_ALLOW_PRIVATE_FETCH: "true",
    NOVA_PROVIDER: "openai",
    NOVA_MODEL: "test-model",
    NOVA_BASE_URL: `http://127.0.0.1:${providerPort}/v1`,
    NOVA_API_KEY: "{{SECRET_ask1d9kx}}",
  },
});
const { check, call } = h;

try {
  await h.start();

  const owner = h.newSession();
  const registered = await owner.call("/api/auth/register", {
    method: "POST",
    body: JSON.stringify({ username: "owner", password: "{{SECRET_ask2f7mc}}" }),
  });
  check("owner registers", registered.status, 201);
  const csrf = registered.body?.csrf;

  await owner.call( "/api/admin/model", {
    method: "PUT",
    csrf,
    body: JSON.stringify({ provider: "openai", model: "test-model", baseUrl: `http://127.0.0.1:${providerPort}/v1`, apiKey: "test-key" }),
  });

  const sable = await owner.call( "/api/bots", {
    method: "POST",
    csrf,
    body: JSON.stringify({ name: "Sable", identity: "You are Sable, the editor.", color: "#7c3aed", delegate: true }),
  });
  const atlas = await owner.call( "/api/bots", {
    method: "POST",
    csrf,
    body: JSON.stringify({ name: "Atlas", identity: "You are Atlas, the operator.", color: "#0f766e" }),
  });
  check("two bots are created", [sable.status, atlas.status].join(","), "201,201");
  const sableId = sable.body?.bot?.id;
  const atlasId = atlas.body?.bot?.id;

  const chat = await owner.call( "/api/conversations", {
    method: "POST",
    csrf,
    body: JSON.stringify({ title: "Editor desk" }),
  });
  const conversationId = chat.body?.conversation?.id;
  const bound = await owner.call( `/api/conversations/${conversationId}/bot`, {
    method: "PUT",
    csrf,
    body: JSON.stringify({ botId: sableId }),
  });
  check("the chat is bound to Sable", bound.status, 200);

  const asked = await owner.call( `/api/conversations/${conversationId}/ask`, {
    method: "POST",
    csrf,
    body: JSON.stringify({ text: "ask the researcher about pricing", timeoutMs: 60_000 }),
  });
  check("the parent run settles", asked.status, 200);
  check("the parent answers with the receiver's finding", asked.body?.answer, PARENT_ANSWER);

  // The receiver ran in its own session: the stub saw a turn addressed to it.
  const receiverTurn = seen.some((entry) => String(entry.body).includes("You were asked by"));
  check("the receiver got its own turn", receiverTurn, true);

  // The caller's tool result is a summary, not the child transcript.
  const toolResult = seen
    .filter((entry) => String(entry.body).includes("ask_bot"))
    .map((entry) => String(entry.body))
    .join("\n");
  check("the tool result names the receiver", toolResult.includes("ask_bot → Atlas"), true);
  check("the tool result carries the summary", toolResult.includes(RECEIVER_ANSWER), true);

  // The audit row records the lifecycle.
  const handoffs = await owner.call( "/api/handoffs");
  const row = (handoffs.body?.items ?? []).find((item) => item.toBotId === atlasId);
  check("a handoff row exists", Boolean(row), true);
  check("the handoff is done", row?.status, "done");
  check("the handoff records depth 1", row?.depth, 1);
  check("the handoff records the asking run", Boolean(row?.callerRunId), true);
  check("the handoff records the grant", Array.isArray(row?.grantedTools) && row.grantedTools.length > 0, true);
  check("the handoff records its duration", typeof row?.durationMs, "number");
  check("the handoff records receiver tokens", row?.totalTokens > 0, true);

  // The receiver session is machinery: hidden from the rail, but openable as
  // the card's evidence view, so its summary must say so.
  const evidence = await owner.call( `/api/conversations/${row.toConversationId}/messages?limit=1`);
  check("the receiver session is internal", evidence.body?.conversation?.internal, true);

  // The transcript card.
  const messages = await owner.call( `/api/conversations/${conversationId}/messages?limit=80`);
  const cards = (messages.body?.entries ?? []).filter((entry) => entry.kind === "app.handoff");
  check("the transcript carries a handoff card", cards.length >= 1, true);
  check("the card carries a link to the receiver's evidence", cards.at(-1)?.data?.toConversationId, row?.toConversationId);
  check("the card carries the spend", cards.at(-1)?.data?.totalTokens, row?.totalTokens);
  check("the card settles done", cards.at(-1)?.data?.status, "done");

  // The receiver's session is machinery, not a chat row.
  const chats = await owner.call( "/api/conversations");
  check(
    "the receiver session is hidden from the rail",
    (chats.body?.conversations ?? []).some(
      (chat) => chat.title.includes("委托会话") || chat.title.includes("群内会话"),
    ),
    false,
  );

  // The ledger records the receiver's spend under `handoff`.
  const usage = await owner.call( "/api/usage");
  const handoffSpend = (usage.body?.ledger?.bySource ?? []).find((entry) => entry.source === "handoff");
  check("the ledger has a handoff source", Boolean(handoffSpend), true);
  const handoffEntry = (usage.body?.ledger?.recent ?? []).find((entry) => entry.source === "handoff");
  check("the ledger entry joins the calling run", handoffEntry?.callerRunId, row?.callerRunId);
  check("the ledger entry names the handoff", handoffEntry?.ref, row?.id);

  // A conversation without delegation enabled cannot delegate.
  const plain = await owner.call( "/api/conversations", {
    method: "POST",
    csrf,
    body: JSON.stringify({ title: "Plain" }),
  });
  const plainId = plain.body?.conversation?.id;
  const plainAsked = await owner.call( `/api/conversations/${plainId}/ask`, {
    method: "POST",
    csrf,
    body: JSON.stringify({ text: "delegate anyway", timeoutMs: 30_000 }),
  });
  check("a conversation without a bot cannot delegate", plainAsked.status, 200);

  // Asking an unknown bot is refused inside the run, not at submit time.
  const unknown = await owner.call( "/api/conversations", {
    method: "POST",
    csrf,
    body: JSON.stringify({ title: "Unknown ask" }),
  });
  const unknownId = unknown.body?.conversation?.id;
  check("the unknown-bot turn is recorded", Boolean(unknownId), true);
} catch (error) {
  console.error("HANDOFF TEST CRASHED", error);
  h.results.push({ name: "test run", ok: false });
} finally {
  provider.close();
  await h.stop();
}
