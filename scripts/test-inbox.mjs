/**
 * End-to-end activity inbox test.
 *
 * The inbox is a projection over things the agent already produced, so this test
 * drives the real path rather than posting a memory by hand: a stub model asks
 * for the `remember` tool, the extension writes a proposal, and the inbox shows
 * it. Then `done` dismisses it and `snooze` moves a second one into the future.
 *
 * That matters because a hand-written API call would not prove the agent's write
 * lands pending, which is the property the inbox exists for.
 */
import { createServer } from "node:http";
import { createNovaHarness, freePort } from "./lib/nova-harness.mjs";

const modelPort = await freePort();
const password = "{{SECRET_inboxpw9x}}";

const MEMORY_TEXT = "The user likes dark mode.";
const SECOND_TEXT = "The user deploys on Fridays.";

function frame(payload) {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

/** Stub model: turn 1 asks for `remember`, later turns answer in text. */
function startModel() {
  let turns = 0;
  const text = { once: MEMORY_TEXT, twice: SECOND_TEXT };
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      turns += 1;
      res.writeHead(200, { "content-type": "text/event-stream" });
      const id = `cmpl-${turns}`;
      const created = Math.floor(Date.now() / 1000);
      const base = { id, object: "chat.completion.chunk", created, model: "stub-model" };
      const wantsTool = turns % 2 === 1;
      if (wantsTool) {
        // Alternate by turn, not by body text: the user writes Chinese and the
        // stub must still produce a different memory on the second ask.
        const memory = turns <= 2 ? text.once : text.twice;
        res.write(
          frame({
            ...base,
            choices: [
              {
                index: 0,
                delta: {
                  role: "assistant",
                  content: "",
                  tool_calls: [
                    { index: 0, id: `call_${turns}`, type: "function", function: { name: "remember", arguments: "" } },
                  ],
                },
                finish_reason: null,
              },
            ],
          }),
        );
        res.write(
          frame({
            ...base,
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      function: { arguments: JSON.stringify({ text: memory, kind: "preference", scope: "account" }) },
                    },
                  ],
                },
                finish_reason: null,
              },
            ],
          }),
        );
        res.write(frame({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }));
      } else {
        res.write(frame({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "Noted." }, finish_reason: null }] }));
        res.write(frame({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
      }
      res.write(frame({ ...base, choices: [], usage: { prompt_tokens: 6, completion_tokens: 2, total_tokens: 8 } }));
      res.end("data: [DONE]\n\n");
    });
  });
  return new Promise((resolve) => server.listen(modelPort, "127.0.0.1", () => resolve(server)));
}

const model = await startModel();
const h = await createNovaHarness({
  prefix: "nova-inbox",
  env: {
    NOVA_PROVIDER: "openai",
    NOVA_QUIET_HOURS_START: "0",
    NOVA_QUIET_HOURS_END: "0",
    NOVA_MODEL: "stub-model",
    NOVA_BASE_URL: `http://127.0.0.1:${modelPort}/v1`,
    NOVA_API_KEY: "{{SECRET_stubk3yn}}",
  },
});
const { check, call } = h;

try {
  await h.start();

  const reg = await call("/api/auth/register", {
    method: "POST",
    body: JSON.stringify({ username: "admin", password }),
  });
  if (reg.status !== 201) throw new Error(`register failed ${JSON.stringify(reg.body)}`);
  const csrf = reg.body.csrf;

  const empty = await call("/api/inbox", {}, csrf);
  check("inbox starts empty", empty.body.count, 0);

  const created = await call("/api/conversations", { method: "POST", body: JSON.stringify({ title: "inbox" }) }, csrf);
  const conversationId = created.body.conversation.id;

  // The model calls remember; the tool writes a pending proposal.
  const asked = await call(
    `/api/conversations/${encodeURIComponent(conversationId)}/ask`,
    { method: "POST", body: JSON.stringify({ text: "我喜欢深色模式。", timeoutMs: 60_000 }) },
    csrf,
  );
  check("the turn is answered", asked.body?.status, "done");

  const withProposal = await call("/api/inbox", {}, csrf);
  check("inbox shows the proposal", withProposal.body.count, 1);
  check("inbox item is a memory", withProposal.body.items[0]?.kind, "memory");
  check("inbox item carries the proposed text", withProposal.body.items[0]?.detail, MEMORY_TEXT);
  check("the brief rides along with the inbox", typeof withProposal.body.brief?.at, "number");
  const proposalId = withProposal.body.items[0]?.id;

  const done = await call(`/api/inbox/${encodeURIComponent(proposalId)}/done`, { method: "POST" }, csrf);
  check("the done decision is accepted", done.body.status, "done");
  check("inbox is empty after done", done.body.inbox.count, 0);

  // Second proposal, then snooze it.
  await call(
    `/api/conversations/${encodeURIComponent(conversationId)}/ask`,
    { method: "POST", body: JSON.stringify({ text: "我周五部署。", timeoutMs: 60_000 }) },
    csrf,
  );
  const second = await call("/api/inbox", {}, csrf);
  check("a second proposal appears", second.body.count, 1);
  const secondId = second.body.items[0]?.id;
  const snoozed = await call(
    `/api/inbox/${encodeURIComponent(secondId)}/snooze`,
    { method: "POST", body: JSON.stringify({ until: Date.now() + 60 * 60_000 }) },
    csrf,
  );
  check("the snooze decision is accepted", snoozed.body.status, "snoozed");
  check("a snoozed item is not shown now", snoozed.body.inbox.count, 0);

  const beatStatus = await call("/api/heartbeat", {}, csrf);
  check("heartbeat status reports its config", beatStatus.body.enabled, true);
  check("heartbeat status reports quiet hours", beatStatus.body.quietHours.end, 0);
  check("heartbeat status reports today's spend", typeof beatStatus.body.spentTodayUsd, "number");

  // A manual heartbeat uses the same decision as the scheduler. There is still
  // something pending worth surfacing, and quiet hours are disabled in this run,
  // so it should fire exactly once and write an unread notification.
  const beat = await call("/api/heartbeat", { method: "POST" }, csrf);
  check("a heartbeat fires when something needs attention", beat.body.fired, true);
  const beatAgain = await call("/api/heartbeat", { method: "POST" }, csrf);
  check("a second heartbeat right after stays silent", beatAgain.body.fired, false);
  check("the second heartbeat says why", beatAgain.body.reason, "checked recently");
  const afterBeat = await call("/api/notifications", {}, csrf);
  check(
    "the heartbeat wrote one unread notification",
    (afterBeat.body.items ?? []).some((item) => String(item.id).startsWith("heartbeat:") && item.read === false),
    true,
  );

  // Done on a notification means read, so the badge and the list agree.
  const beatNote = (afterBeat.body.items ?? []).find((item) => String(item.id).startsWith("heartbeat:") && !item.read);
  if (beatNote) {
    const doneNote = await call(`/api/inbox/${encodeURIComponent(`notification:${beatNote.id}`)}/done`, { method: "POST" }, csrf);
    check("done on a notification marks it read", doneNote.body.status, "done");
    const notesAfter = await call("/api/notifications", {}, csrf);
    const reread = (notesAfter.body.items ?? []).find((item) => item.id === beatNote.id);
    check("the notification is read in the store", reread?.read, true);
  }

  // The memory store still holds both proposals; the inbox only hides them.
  const memory = await call("/api/memory", {}, csrf);
  check("dismissing does not delete the proposal", (memory.body.pending ?? []).length, 2);
} catch (error) {
  console.error("FATAL", error);
  console.error(h.log.text.slice(-2500));
  process.exitCode = 1;
} finally {
  model.close();
  await h.stop();
}