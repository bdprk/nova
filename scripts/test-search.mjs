/**
 * End-to-end transcript search test.
 *
 * Boots a real server against a scripted OpenAI-compatible provider, has one
 * account chat twice, and checks that /api/search finds the committed messages
 * and nothing from a second account.
 */
import { createServer } from "node:http";
import { createNovaHarness } from "./lib/nova-harness.mjs";

const replies = [
  "The release ships on Friday after the migration check.",
  "Noted: keep the answer short.",
  "unused",
];
let replyIndex = 0;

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
  req.on("data", () => {});
  req.on("end", () => {
    const content = replies[Math.min(replyIndex, replies.length - 1)];
    replyIndex += 1;
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(sseCompletion(content));
  });
});
await new Promise((resolve) => provider.listen(0, "127.0.0.1", resolve));
const providerPort = provider.address().port;

const h = await createNovaHarness({
  prefix: "nova-search",
  env: {
    NOVA_PROVIDER: "openai",
    NOVA_MODEL: "test-model",
    NOVA_BASE_URL: `http://127.0.0.1:${providerPort}/v1`,
    NOVA_API_KEY: "test-key",
  },
});
const { check } = h;

try {
  await h.start();

  const alice = h.newSession();
  const bob = h.newSession();
  const aliceReg = await alice.call( "/api/auth/register", {
    method: "POST",
    body: JSON.stringify({ username: "alice", password: "hunter2hunter2" }),
  });
  check("alice registers", aliceReg.status, 201);
  const aliceCsrf = aliceReg.body?.csrf;

  const bobReg = await bob.call( "/api/auth/register", {
    method: "POST",
    body: JSON.stringify({ username: "bob", password: "hunter2hunter2" }),
  });
  check("bob registers", bobReg.status, 201);

  const chat = await alice.call( "/api/conversations", {
    method: "POST",
    csrf: aliceCsrf,
    body: JSON.stringify({ title: "Search fixture" }),
  });
  check("alice creates a conversation", chat.status, 201);
  const conversationId = chat.body?.conversation?.id;

  const answer = await alice.call( `/api/conversations/${conversationId}/ask`, {
    method: "POST",
    csrf: aliceCsrf,
    body: JSON.stringify({ text: "When does the release ship?", timeoutMs: 30_000 }),
  });
  check("the model answers", answer.status, 200);
  check("the answer is the scripted reply", answer.body?.answer?.includes("Friday"), true);

  const hits = await alice.call( "/api/search?q=friday");
  check("search answers", hits.status, 200);
  check("search finds the assistant reply", hits.body?.hits?.length, 1);
  check("the hit is an assistant message", hits.body?.hits?.[0]?.kind, "assistant");
  check("the hit belongs to the chat", hits.body?.hits?.[0]?.conversationId, conversationId);
  check("the excerpt keeps the match", hits.body?.hits?.[0]?.excerpt?.toLowerCase().includes("friday"), true);

  const userHits = await alice.call( "/api/search?q=RELEASE");
  check("search is case-insensitive and finds both sides", userHits.body?.hits?.length, 2);

  const multi = await alice.call( "/api/search?q=friday%20migration");
  check("multiple words are ANDed", multi.body?.hits?.length, 1);

  const partial = await alice.call( "/api/search?q=friday%20zzz-not-here");
  check("one missing word rejects the message", partial.body?.hits?.length, 0);

  const miss = await alice.call( "/api/search?q=zzz-not-here");
  check("an absent phrase finds nothing", miss.body?.hits?.length, 0);

  const bobHits = await bob.call( "/api/search?q=friday");
  check("bob cannot search alice's messages", bobHits.body?.hits?.length, 0);
} catch (error) {
  console.error("Search test failed:", error.message);
  console.error(h.log.text.slice(-2000));
  process.exitCode = 1;
} finally {
  provider.close();
  await h.stop();
}
