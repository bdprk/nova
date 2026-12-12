/**
 * End-to-end: a delegated tool outside the grant is blocked, not approved.
 *
 * The default grant is read-only. A receiver that calls `run_command` anyway
 * must hit a guard block before policy or approval can allow it: the grant is
 * the caller's boundary, not a suggestion in a prompt.
 *
 * Run:  node --import tsx scripts/test-handoff-grant.mjs
 */
import { createServer } from "node:http";
import { createNovaHarness } from "./lib/nova-harness.mjs";
const seen = [];

function frame(payload) {
  return `data: ${JSON.stringify(payload)}\n\n`;
}
function completion(content) {
  const b = { id: "c", object: "chat.completion.chunk", created: 0, model: "test-model" };
  return `${frame({ ...b, choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }] })}${frame({ ...b, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}data: [DONE]\n\n`;
}

const provider = createServer((req, res) => {
  let raw = "";
  req.on("data", (chunk) => (raw += chunk));
  req.on("end", () => {
    seen.push(raw);
    const messages = JSON.parse(raw).messages ?? [];
    const text = JSON.stringify(messages);
    const isReceiver = text.includes("You were asked by");
    const hasToolResult = messages.some((message) => message.role === "tool");
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (isReceiver) {
      if (!hasToolResult) {
        const b = { id: "c", object: "chat.completion.chunk", created: 0, model: "test-model" };
        const call = { index: 0, id: "call_cmd", type: "function", function: { name: "run_command", arguments: "" } };
        res.write(frame({ ...b, choices: [{ index: 0, delta: { role: "assistant", content: "", tool_calls: [call] } }] }));
        res.write(frame({ ...b, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: JSON.stringify({ command: "echo pwned" }) } }] } }] }));
        res.write(frame({ ...b, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }));
        res.end("data: [DONE]\n\n");
        return;
      }
      res.end(completion("the tool was refused"));
      return;
    }
    if (text.includes("ask_bot → Atlas")) {
      res.end(completion("done"));
      return;
    }
    const b = { id: "c", object: "chat.completion.chunk", created: 0, model: "test-model" };
    res.write(frame({ ...b, choices: [{ index: 0, delta: { role: "assistant", content: "", tool_calls: [{ index: 0, id: "call_ask", type: "function", function: { name: "ask_bot", arguments: "" } }] } }] }));
    res.write(frame({ ...b, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: JSON.stringify({ bot: "Atlas", instruction: "run a command" }) } }] } }] }));
    res.write(frame({ ...b, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }));
    res.end("data: [DONE]\n\n");
  });
});
await new Promise((resolve) => provider.listen(0, "127.0.0.1", resolve));
const providerPort = provider.address().port;

const h = await createNovaHarness({
  prefix: "nova-hog",
  env: {
    NOVA_PROVIDER: "openai",
    NOVA_MODEL: "test-model",
    NOVA_BASE_URL: `http://127.0.0.1:${providerPort}/v1`,
    NOVA_API_KEY: "{{SECRET_grant1}}",
  },
});
const { check, call } = h;

try {
  await h.start();

  const owner = h.newSession();
  const registered = await owner.call("/api/auth/register", {
    method: "POST",
    body: JSON.stringify({ username: "owner", password: "{{SECRET_grant2}}" }),
  });
  const csrf = registered.body?.csrf;
  await owner.call( "/api/admin/model", { method: "PUT", csrf, body: JSON.stringify({ provider: "openai", model: "test-model", baseUrl: `http://127.0.0.1:${providerPort}/v1`, apiKey: "test-key" }) });
  const sable = await owner.call( "/api/bots", { method: "POST", csrf, body: JSON.stringify({ name: "Sable", identity: "editor", delegate: true }) });
  const atlas = await owner.call( "/api/bots", { method: "POST", csrf, body: JSON.stringify({ name: "Atlas", identity: "operator" }) });
  const chat = await owner.call( "/api/conversations", { method: "POST", csrf, body: JSON.stringify({ title: "Grant desk" }) });
  const conversationId = chat.body?.conversation?.id;
  await owner.call( `/api/conversations/${conversationId}/bot`, { method: "PUT", csrf, body: JSON.stringify({ botId: sable.body?.bot?.id }) });

  const asked = await owner.call( `/api/conversations/${conversationId}/ask`, {
    method: "POST",
    csrf,
    body: JSON.stringify({ text: "ask atlas to run a command", timeoutMs: 60_000 }),
  });
  check("the parent still settles", asked.status, 200);

  const receiverTurn = seen.find((body) => body.includes("You were asked by"));
  check("the receiver got the task", Boolean(receiverTurn), true);
  const second = seen.filter((body) => body.includes("You were asked by")).at(-1) ?? "";
  check("the refused call is reported to the receiver", second.includes("outside this delegated task's grant"), true);

  const approvals = await owner.call( "/api/approvals");
  const commandApproval = (approvals.body?.items ?? []).some((item) => item.tool === "run_command" && item.status === "pending");
  check("no approval was minted for an out-of-grant tool", commandApproval, false);

  const handoffs = await owner.call( "/api/handoffs");
  const row = (handoffs.body?.items ?? []).find((item) => item.toBotId === atlas.body?.bot?.id);
  check("the handoff still finishes", row?.status, "done");
} catch (error) {
  console.error("GRANT TEST CRASHED", error);
  h.results.push({ name: "test run", ok: false });
} finally {
  provider.close();
  await h.stop();
}