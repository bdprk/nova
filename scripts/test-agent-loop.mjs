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
import { createServer as createTcpServer } from "node:net";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";

const freePort = () =>
  new Promise((resolve) => {
    const probe = createTcpServer();
    probe.listen(0, "127.0.0.1", () => {
      const chosen = probe.address().port;
      probe.close(() => resolve(chosen));
    });
  });

const root = process.cwd();
const dataDir = mkdtempSync(join(tmpdir(), "nova-loop-"));
const piDir = mkdtempSync(join(tmpdir(), "nova-loop-pi-"));
mkdirSync(piDir, { recursive: true });

const MEMORY_TEXT = "The user still deploys to a VPS on Fridays.";
const modelPort = await freePort();
const appPort = await freePort();
const base = `http://127.0.0.1:${appPort}`;
const password = "{{SECRET_loop7pw3x}}";

const results = [];
function check(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}  (${JSON.stringify(actual)} vs ${JSON.stringify(expected)})`);
}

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


const cookies = new Map();
function cookieHeader() {
  return [...cookies].map(([key, value]) => `${key}=${value}`).join("; ");
}
function absorb(response) {
  for (const line of response.headers.getSetCookie?.() ?? []) {
    const [pair] = line.split(";");
    const eq = pair.indexOf("=");
    if (eq > 0) cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
  }
}
async function call(path, init = {}, csrf) {
  const headers = { ...(init.headers ?? {}) };
  if (init.body !== undefined) headers["content-type"] = "application/json";
  const cookie = cookieHeader();
  if (cookie) headers.cookie = cookie;
  if (csrf) headers["x-nova-csrf"] = csrf;
  const response = await fetch(`${base}${path}`, { ...init, headers });
  absorb(response);
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const model = await startModel();
const child = spawn(process.execPath, ["--import", "tsx", join(root, "src/server.ts")], {
  cwd: root,
  env: {
    ...process.env,
    NOVA_PORT: String(appPort),
    NOVA_DATA_DIR: dataDir,
    // Tests must not read the operator runtime file; its paths would win over
    // the throwaway directory this script chose.
    NOVA_RUNTIME_SETTINGS_PATH: `${dataDir}/runtime.json`,
    NOVA_CHANNELS_AUTOSTART: "false",
    NOVA_SANDBOX: "none",
    NOVA_MEMORY_VECTORS: "lexical",
    PI_AGENT_DIR: piDir,
    NOVA_PROVIDER: "openai",
    NOVA_MODEL: "stub-model",
    NOVA_BASE_URL: `http://127.0.0.1:${modelPort}/v1`,
    NOVA_API_KEY: "{{SECRET_stub2n8q}}",
  },
  stdio: ["ignore", "pipe", "pipe"],
});
let log = "";
child.stdout.on("data", (chunk) => (log += chunk));
child.stderr.on("data", (chunk) => (log += chunk));

try {
  let healthy = false;
  for (let attempt = 0; attempt < 200; attempt += 1) {
    try {
      healthy = (await fetch(`${base}/api/health`)).ok;
      if (healthy) break;
    } catch {}
    await sleep(250);
  }
  if (!healthy) throw new Error(`server did not boot\n${log}`);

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
  console.error(log.slice(-2500));
  process.exitCode = 1;
} finally {
  child.kill();
  model.close();
  await sleep(600);
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(piDir, { recursive: true, force: true });
  const failed = results.filter((entry) => !entry.ok).length;
  if (failed > 0 && process.exitCode === undefined) process.exitCode = 1;
  console.log(`\n${results.length - failed}/${results.length} checks passed`);
}
