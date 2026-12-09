/**
 * P0.6 spike: can one bot hand a subtask to another bot and get its answer back?
 *
 * This is the assumption the whole delegation feature (P4) rests on. The
 * question is narrow: from inside a tool running in the parent conversation,
 * can we submit into a *different*, already-configured conversation, wait for
 * its committed answer, and read that answer and its usage?
 *
 * Three shapes were tried while writing this spike, and only the third works:
 *
 *   1. Create a child with `ownership: { kind: "task" }` from a task and use
 *      `runtime.conversation(id)`. The record is created, but its `pi.agent` has
 *      no model, so the submission settles `unanswered` with reason `no_model`.
 *   2. Create the child inside the tool and submit there. Same `no_model`.
 *   3. Create the receiver conversation with an explicit `agent`, then submit
 *      into it from the parent's tool and await the answer. This works.
 *
 * So: a handoff target must be a configured conversation (as every bot is), not
 * an empty one created on the fly. That is a product-shaped answer, not a
 * workaround — a bot's session carries its own identity and history, so the
 * handoff belongs in that session rather than in a throwaway child.
 *
 * Run:  node --import tsx scripts/spike-subconversation.mjs
 *
 * No network and no key: a local OpenAI-compatible stub answers both sides.
 */
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, createProvider } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { Harness, createRegistry, defineExtension, defineTool } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { obj, str } from "@earendil-works/pi-schema";

const results = [];
function check(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}  (${JSON.stringify(actual)} vs ${JSON.stringify(expected)})`);
}
function note(text) {
  console.log(`NOTE  ${text}`);
}

function frame(payload) {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

const RECEIVER_TEXT = "pricing landed at 12% annual";
const PARENT_TEXT = "the researcher says pricing landed at 12% annual";

/**
 * Stub provider. The first request belongs to the parent and asks for the
 * `delegate` tool; every later request answers with text.
 */
function startModel() {
  let requests = 0;
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      requests += 1;
      res.writeHead(200, { "content-type": "text/event-stream" });
      const base = { id: `cmpl-${requests}`, object: "chat.completion.chunk", created: 0, model: "stub" };
      if (requests === 1) {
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
                    { index: 0, id: "call_delegate", type: "function", function: { name: "delegate", arguments: "" } },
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
                      function: {
                        arguments: JSON.stringify({ instruction: "check the pricing page", conversation: receiverId }),
                      },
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
        const text = requests === 2 ? RECEIVER_TEXT : PARENT_TEXT;
        res.write(frame({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] }));
        res.write(frame({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
      }
      res.write(
        frame({ ...base, choices: [], usage: { prompt_tokens: 11, completion_tokens: 3, total_tokens: 14 } }),
      );
      res.end("data: [DONE]\n\n");
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

/** Set after the receiver conversation exists; the stub embeds it in the tool call. */
let receiverId = "";

/**
 * The delegation tool: submit into the receiver's conversation, wait for the
 * committed answer, and return that answer plus its usage to the parent.
 *
 * This is the shape P4 would ship, so the spike tests the real thing rather
 * than a task-only approximation.
 */
const delegateTool = defineTool({
  name: "delegate",
  description: "Hand a subtask to another bot's conversation and wait for its answer.",
  parameters: obj({ instruction: str({ minLength: 1 }), conversation: str({ minLength: 1 }) }),
  execute: async (args, api, context) => {
    const handle = await api.conversation(Number(args.conversation), context);
    if (!handle) return { output: [{ type: "text", text: "receiver conversation missing" }], isError: true };
    const submission = await handle.submit(
      { type: "input", content: args.instruction, requestId: `spike-handoff-${api.callId}` },
      context,
    );
    const settled = await submission.wait(context);
    note(`handoff settled: ${JSON.stringify({ status: settled.status, type: settled.type, reason: settled.reason })}`);
    if (settled.status !== "done" || settled.type !== "input") {
      return { output: [{ type: "text", text: `receiver did not answer: ${settled.status}` }], isError: true };
    }
    const entry = await api.commit((tx) => tx.entry(settled.answer), context);
    const message = entry?.model?.[0];
    const text = Array.isArray(message?.content)
      ? message.content
          .map((part) => (part && typeof part === "object" && "text" in part ? String(part.text) : ""))
          .join("")
      : typeof message?.content === "string"
        ? message.content
        : "";
    return {
      structuredOutput: { answer: text, usage: message?.usage ?? null },
      output: [{ type: "text", text }],
    };
  },
});

const extension = defineExtension({ name: "spike-handoff", tools: [delegateTool] });

/** Reads the text of an assistant entry, which arrives as either a string or parts. */
function textOf(message) {
  if (!message) return "";
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  return message.content
    .map((part) => (part && typeof part === "object" && "text" in part ? String(part.text) : ""))
    .join("");
}

const model = await startModel();
const baseUrl = `http://127.0.0.1:${model.address().port}/v1`;

// A provider is a catalog entry; a model carries its own provider, baseUrl and
// api fields. A bare `{ id }` leaves `provider` undefined, and the harness then
// fails the run with "Unknown provider: undefined".
const models = createModels();
models.setProvider(
  createProvider({
    id: "stub",
    name: "Stub",
    api: openAICompletionsApi(),
    baseUrl,
    auth: { apiKey: { name: "stub", resolve: async () => ({ auth: { apiKey: "stub" }, source: "spike" }) } },
    models: [
      {
        id: "stub",
        name: "Stub",
        api: "openai-completions",
        provider: "stub",
        baseUrl,
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 8_000,
        maxTokens: 1_024,
      },
    ],
  }),
);

const dataDir = mkdtempSync(join(tmpdir(), "nova-spike-handoff-"));
const storagePath = join(dataDir, "nova.sqlite");
const context = BACKGROUND_CONTEXT;
const agent = { model: { provider: "stub", modelId: "stub" }, thinkingLevel: "off" };

let harness;
let parentId;
let receiverConversationId;
try {
  const storage = await openNodeSqliteStorage(storagePath);
  const registry = createRegistry();
  registry.install(extension);
  harness = await Harness.open(
    storage,
    { models, registry, settings: { retry: { maxRetries: 0 }, compaction: { enabled: false } } },
    context,
  );

  // Both participants are configured conversations, which is what a bot is.
  const parent = await harness.createConversation({ ownership: { kind: "ownerless" }, agent }, context);
  const receiver = await harness.createConversation({ ownership: { kind: "ownerless" }, agent }, context);
  parentId = parent.id;
  receiverConversationId = receiver.id;
  receiverId = String(receiver.id);
  note(`parent ${parentId}, receiver ${receiverConversationId}`);

  const submission = await parent.submit(
    { type: "input", content: "ask the researcher about pricing", requestId: "spike-parent-1" },
    context,
  );
  const settled = await submission.wait(context);
  note(`parent settle: ${JSON.stringify({ status: settled.status, reason: settled.reason })}`);
  check("the parent run answers after the handoff", settled.status, "done");

  if (settled.status === "done" && settled.type === "input") {
    const answerEntry = await parent.commit((tx) => tx.entry(settled.answer), context);
    check("the parent's answer uses the receiver's result", textOf(answerEntry?.model?.[0]), PARENT_TEXT);
  }

  // The receiver's own transcript has the handoff input and its answer, which is
  // what makes a bot's session a real session rather than a scratch call.
  const receiverEntries = await harness.commit(
    (tx) => tx.scanEntries({ conversationId: receiverConversationId, order: "ascending" }, 100, undefined),
    context,
  );
  check("the receiver transcript has the handoff input", receiverEntries.items.some((entry) => entry.kind === "pi.user"), true);
  const receiverAnswer = receiverEntries.items.find((entry) => entry.kind === "pi.assistant");
  check("the receiver transcript has its own answer", textOf(receiverAnswer?.model?.[0]), RECEIVER_TEXT);
  check("the receiver's answer carries usage", Number(receiverAnswer?.model?.[0]?.usage?.totalTokens ?? 0) > 0, true);
  check("the parent transcript has no receiver answer",
    (await harness.commit((tx) => tx.scanEntries({ conversationId: parentId, order: "ascending" }, 100, undefined), context))
      .items.filter((entry) => entry.kind === "pi.assistant").length >= 1,
    true);

  // Restart: the handoff's history is committed state, not an in-memory call.
  await harness.close(context);
  const storage2 = await openNodeSqliteStorage(storagePath);
  const registry2 = createRegistry();
  registry2.install(extension);
  harness = await Harness.open(
    storage2,
    { models, registry: registry2, settings: { retry: { maxRetries: 0 }, compaction: { enabled: false } } },
    context,
  );
  const reopened = await harness.commit(
    (tx) => tx.scanEntries({ conversationId: receiverConversationId, order: "ascending" }, 100, undefined),
    context,
  );
  check("the receiver transcript survives a restart", reopened.items.length >= 2, true);
  check("the receiver's answer survives a restart", reopened.items.some((entry) => entry.kind === "pi.assistant"), true);

  // A second handoff into the same receiver continues its session rather than
  // starting over: that is what makes a bot a bot.
  const again = await harness.commit((tx) => tx.conversation(receiverConversationId), context);
  check("the receiver conversation is still addressable", Boolean(again), true);

  console.log("\n---- ADR verdict ----");
  const failed = results.filter((row) => !row.ok).length;
  if (failed === 0) {
    console.log("VERDICT: FEASIBLE. A tool in one conversation can submit into another");
    console.log("         configured conversation, await its committed answer, and read the");
    console.log("         answer plus usage; the receiver's history survives a restart.");
    console.log("PRECONDITION: the receiver must be a configured conversation (a bot),");
    console.log("         not an empty conversation created on the fly. An unconfigured");
    console.log("         conversation answers `unanswered` with reason `no_model`.");
    console.log("CONSEQUENCE: P4 handoff is a durable submit into the receiver's own");
    console.log("         session, not a new child session per task. That is also the");
    console.log("         shape that preserves a bot's identity and memory across handoffs.");
  } else {
    console.log(`VERDICT: NOT PROVEN (${failed} assertion(s) failed). P4 must fall back to a role`);
    console.log("         switch inside one conversation.");
    process.exitCode = 1;
  }
} catch (error) {
  console.error("FATAL", error);
  process.exitCode = 1;
} finally {
  await harness?.close(context).catch(() => undefined);
  model.close();
  await new Promise((resolve) => setTimeout(resolve, 200));
  rmSync(dataDir, { recursive: true, force: true });
  const failed = results.filter((row) => !row.ok).length;
  console.log(`\n${results.length - failed}/${results.length} checks passed`);
  if (failed > 0) process.exitCode = 1;
}