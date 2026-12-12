/**
 * End-to-end: delegation budgets stop a runaway task.
 *
 * Two failure modes are checked against a real server:
 *
 *   - token: the receiver answers, but its usage is far over the cap, so the
 *     handoff is recorded as failed with a token-budget error;
 *   - time: the receiver never answers within the wall-clock budget, so the
 *     caller stops waiting and the row fails with a time-budget error.
 *
 * Run:  NOVA_HANDOFF_TIMEOUT_MS=4000 NOVA_HANDOFF_MAX_TOKENS=1000 \
 *       node --import tsx scripts/test-handoff-budget.mjs
 */
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";

const root = process.cwd();
const dataDir = mkdtempSync(join(tmpdir(), "nova-hob-"));
const piDir = mkdtempSync(join(tmpdir(), "nova-hob-pi-"));
const port = 5300 + Math.floor(Math.random() * 90);
const base = `http://127.0.0.1:${port}`;

function frame(payload) {
  return `data: ${JSON.stringify(payload)}\n\n`;
}
function completion(content, totalTokens) {
  const b = { id: "c", object: "chat.completion.chunk", created: 0, model: "test-model" };
  return `${frame({ ...b, choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }] })}${
    frame({ ...b, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })
  }${frame({ ...b, choices: [], usage: { prompt_tokens: totalTokens, completion_tokens: 1, total_tokens: totalTokens } })}data: [DONE]\n\n`;
}

const provider = createServer((req, res) => {
  let raw = "";
  req.on("data", (chunk) => (raw += chunk));
  req.on("end", () => {
    const messages = JSON.parse(raw).messages ?? [];
    const text = JSON.stringify(messages);
    const isReceiver = text.includes("You were asked by");
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (isReceiver) {
      // The slow scenario is told to stall; the token scenario answers with an
      // over-budget usage figure.
      if (text.includes("slow task")) {
        setTimeout(() => res.end(completion("too late", 2)), 30_000);
        return;
      }
      res.end(completion("an expensive answer", 5_000));
      return;
    }
    if (text.includes("ask_bot → Atlas")) {
      res.end(completion("the host acknowledges", 10));
      return;
    }
    const slow = text.includes("slow task");
    const b = { id: "c", object: "chat.completion.chunk", created: 0, model: "test-model" };
    res.write(
      frame({
        ...b,
        choices: [
          {
            index: 0,
            delta: {
              role: "assistant",
              content: "",
              tool_calls: [{ index: 0, id: "call_ask", type: "function", function: { name: "ask_bot", arguments: "" } }],
            },
          },
        ],
      }),
    );
    res.write(
      frame({
        ...b,
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: 0,
                  function: {
                    arguments: JSON.stringify({
                      bot: "Atlas",
                      instruction: slow ? "slow task" : "expensive task",
                    }),
                  },
                },
              ],
            },
          },
        ],
      }),
    );
    res.write(frame({ ...b, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }));
    res.write(frame({ ...b, choices: [], usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 } }));
    res.end("data: [DONE]\n\n");
  });
});
await new Promise((resolve) => provider.listen(0, "127.0.0.1", resolve));
const providerPort = provider.address().port;

const child = spawn(process.execPath, ["--import", "tsx", join(root, "src/server.ts")], {
  cwd: root,
  env: {
    ...process.env,
    NOVA_PORT: String(port),
    NOVA_DATA_DIR: dataDir,
    // Tests must not read the operator runtime file; its paths would win over
    // the throwaway directory this script chose.
    NOVA_RUNTIME_SETTINGS_PATH: `${dataDir}/runtime.json`,
    NOVA_CHANNELS_AUTOSTART: "false",
    NOVA_SANDBOX: "none",
    NOVA_MEMORY_VECTORS: "off",
    NOVA_PROVIDER: "openai",
    NOVA_MODEL: "test-model",
    NOVA_BASE_URL: `http://127.0.0.1:${providerPort}/v1`,
    NOVA_API_KEY: "{{SECRET_hob4n1q}}",
    NOVA_HANDOFF_TIMEOUT_MS: "5000",
    NOVA_HANDOFF_MAX_TOKENS: "1000",
    PI_AGENT_DIR: piDir,
  },
  stdio: ["ignore", "pipe", "pipe"],
});
let log = "";
child.stdout.on("data", (chunk) => (log += chunk));
child.stderr.on("data", (chunk) => (log += chunk));

const results = [];
function check(name, actual, expected) {
  const ok = actual === expected;
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}  (${JSON.stringify(actual)} vs ${JSON.stringify(expected)})`);
}
function jar() {
  const cookies = new Map();
  return {
    header: () => [...cookies].map(([key, value]) => `${key}=${value}`).join("; "),
    absorb(response) {
      for (const line of response.headers.getSetCookie?.() ?? []) {
        const [pair] = line.split(";");
        const eq = pair.indexOf("=");
        if (eq > 0) cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
      }
    },
  };
}
async function call(session, path, init = {}) {
  const headers = { ...(init.headers ?? {}) };
  if (init.body !== undefined) headers["content-type"] = "application/json";
  const cookie = session.header();
  if (cookie) headers.cookie = cookie;
  if (init.csrf) headers["x-nova-csrf"] = init.csrf;
  const response = await fetch(`${base}${path}`, { ...init, headers });
  session.absorb(response);
  return { status: response.status, body: await response.json().catch(() => null) };
}

async function newChat(owner, csrf, botId, title) {
  const chat = await call(owner, "/api/conversations", {
    method: "POST",
    csrf,
    body: JSON.stringify({ title }),
  });
  const id = chat.body?.conversation?.id;
  await call(owner, `/api/conversations/${id}/bot`, {
    method: "PUT",
    csrf,
    body: JSON.stringify({ botId }),
  });
  return id;
}

try {
  let ready = false;
  for (let attempt = 0; attempt < 240; attempt += 1) {
    try {
      if ((await fetch(`${base}/api/health`)).ok) {
        ready = true;
        break;
      }
    } catch {
      // booting
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  if (!ready) throw new Error(`server never became ready\n${log}`);

  const owner = jar();
  const registered = await call(owner, "/api/auth/register", {
    method: "POST",
    body: JSON.stringify({ username: "owner", password: "{{SECRET_hob7m3w}}" }),
  });
  const csrf = registered.body?.csrf;
  await call(owner, "/api/admin/model", {
    method: "PUT",
    csrf,
    body: JSON.stringify({ provider: "openai", model: "test-model", baseUrl: `http://127.0.0.1:${providerPort}/v1`, apiKey: "test-key" }),
  });
  const sable = await call(owner, "/api/bots", {
    method: "POST",
    csrf,
    body: JSON.stringify({ name: "Sable", identity: "editor", delegate: true }),
  });
  const atlas = await call(owner, "/api/bots", {
    method: "POST",
    csrf,
    body: JSON.stringify({ name: "Atlas", identity: "researcher" }),
  });
  const atlasId = atlas.body?.bot?.id;

  const tokenChat = await newChat(owner, csrf, sable.body?.bot?.id, "Token budget");
  const tokenAsk = await call(owner, `/api/conversations/${tokenChat}/ask`, {
    method: "POST",
    csrf,
    body: JSON.stringify({ text: "run the expensive task", timeoutMs: 60_000 }),
  });
  check("the token-budget turn still answers the person", tokenAsk.status, 200);

  const slowChat = await newChat(owner, csrf, sable.body?.bot?.id, "Time budget");
  const started = Date.now();
  const slowAsk = await call(owner, `/api/conversations/${slowChat}/ask`, {
    method: "POST",
    csrf,
    body: JSON.stringify({ text: "run the slow task", timeoutMs: 60_000 }),
  });
  const elapsed = Date.now() - started;
  check("the time-budget turn still answers the person", slowAsk.status, 200);
  check("the wait stops at the handoff budget", elapsed < 20_000, true);

  const handoffs = await call(owner, "/api/handoffs");
  const rows = (handoffs.body?.items ?? []).filter((row) => row.toBotId === atlasId);
  const tokenRow = rows.find((row) => row.instruction.includes("expensive"));
  const slowRow = rows.find((row) => row.instruction.includes("slow"));
  check("both over-budget rows exist", Boolean(tokenRow && slowRow), true);
  check("the token overrun is failed", tokenRow?.status, "failed");
  check("the token overrun names the budget", /token budget exceeded/.test(tokenRow?.error ?? ""), true);
  check("the timeout is failed", slowRow?.status, "failed");
  check("the timeout names the budget", /time budget exceeded/.test(slowRow?.error ?? ""), true);

  // A failed handoff is still inspectable: the card carries the receiver's
  // session so the owner can read why the turn went wrong.
  const tokenMessages = await call(owner, `/api/conversations/${tokenChat}/messages?limit=40`);
  const tokenCards = (tokenMessages.body?.entries ?? []).filter((entry) => entry.kind === "app.handoff");
  check("a failed handoff still carries evidence", tokenCards.at(-1)?.data?.toConversationId, tokenRow?.toConversationId);

  // A failed delegation is work the owner may want to retry, so it must reach
  // the activity inbox rather than living only in the chat transcript.
  const inbox = await call(owner, "/api/inbox");
  const handoffItems = (inbox.body?.items ?? []).filter((item) => item.kind === "handoff");
  check("failed delegations reach the inbox", handoffItems.length >= 1, true);
  check(
    "the inbox row names the budget failure",
    handoffItems.some((item) => /token budget exceeded|time budget exceeded/.test(item.detail ?? "")),
    true,
  );
} catch (error) {
  console.error("BUDGET TEST CRASHED", error);
  results.push({ name: "test run", ok: false });
} finally {
  child.kill();
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, 2_000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
  try {
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    rmSync(piDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    // A leftover temp directory is not a test failure.
  }
  const failed = results.filter((entry) => !entry.ok).length;
  console.log(`\n${results.length - failed}/${results.length} checks passed`);
  process.exit(failed > 0 ? 1 : 0);
}