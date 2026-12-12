/**
 * End-to-end: two conversations asking one bot are served one at a time.
 *
 * The receiver session is a single history, so two interleaved tasks would
 * corrupt it. The service queues per bot × group; this drives two concurrent
 * asks and asserts the receiver never had two turns in flight, both rows are
 * done, and both conversations share the same receiver session.
 *
 * Run:  node --import tsx scripts/test-handoff-queue.mjs
 */
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";

const root = process.cwd();
const dataDir = mkdtempSync(join(tmpdir(), "nova-hoq-"));
const piDir = mkdtempSync(join(tmpdir(), "nova-hoq-pi-"));
const port = 5400 + Math.floor(Math.random() * 90);
const base = `http://127.0.0.1:${port}`;

let activeReceiver = 0;
let maxReceiver = 0;
const receiverAnswers = [];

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
      activeReceiver += 1;
      maxReceiver = Math.max(maxReceiver, activeReceiver);
      const which = /Instruction: (\w+) task/.exec(text)?.[1] ?? "x";
      setTimeout(() => {
        activeReceiver -= 1;
        receiverAnswers.push(which);
        res.end(completion(`answered the ${which} task`, 10));
      }, 1_500);
      return;
    }
    if (text.includes("ask_bot → Atlas")) {
      res.end(completion("the host acknowledges", 10));
      return;
    }
    const which = text.includes("alpha") ? "alpha" : "beta";
    const b = { id: "c", object: "chat.completion.chunk", created: 0, model: "test-model" };
    res.write(frame({ ...b, choices: [{ index: 0, delta: { role: "assistant", content: "", tool_calls: [{ index: 0, id: "call_ask", type: "function", function: { name: "ask_bot", arguments: "" } }] } }] }));
    res.write(
      frame({
        ...b,
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                { index: 0, function: { arguments: JSON.stringify({ bot: "Atlas", instruction: `${which} task` }) } },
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
    NOVA_RUNTIME_SETTINGS_PATH: `${dataDir}/runtime.json`,
    NOVA_CHANNELS_AUTOSTART: "false",
    NOVA_SANDBOX: "none",
    NOVA_MEMORY_VECTORS: "off",
    NOVA_PROVIDER: "openai",
    NOVA_MODEL: "test-model",
    NOVA_BASE_URL: `http://127.0.0.1:${providerPort}/v1`,
    NOVA_API_KEY: "{{SECRET_hoq4m2p}}",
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
  const chat = await call(owner, "/api/conversations", { method: "POST", csrf, body: JSON.stringify({ title }) });
  await call(owner, `/api/conversations/${chat.body?.conversation?.id}/bot`, {
    method: "PUT",
    csrf,
    body: JSON.stringify({ botId }),
  });
  return chat.body?.conversation?.id;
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
    body: JSON.stringify({ username: "owner", password: "{{SECRET_hoq8k3v}}" }),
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
  const alpha = await newChat(owner, csrf, sable.body?.bot?.id, "Alpha");
  const beta = await newChat(owner, csrf, sable.body?.bot?.id, "Beta");

  const ask = (chat, text) =>
    call(owner, `/api/conversations/${chat}/ask`, {
      method: "POST",
      csrf,
      body: JSON.stringify({ text, timeoutMs: 60_000 }),
    });
  const [first, second] = await Promise.all([ask(alpha, "alpha task please"), ask(beta, "beta task please")]);
  check("the first caller answers", first.status, 200);
  check("the second caller answers", second.status, 200);

  check("the receiver never ran two tasks at once", maxReceiver, 1);
  check("both receiver turns happened", receiverAnswers.length, 2);

  const handoffs = await call(owner, "/api/handoffs");
  const rows = (handoffs.body?.items ?? []).filter((row) => row.toBotId === atlas.body?.bot?.id);
  check("both handoffs were recorded", rows.length, 2);
  check("both handoffs finished", rows.every((row) => row.status === "done"), true);
  check("both used the same receiver session", rows[0]?.toConversationId === rows[1]?.toConversationId, true);
} catch (error) {
  console.error("QUEUE TEST CRASHED", error);
  results.push({ name: "test run", ok: false });
} finally {
  child.kill();
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, 2_000);
    child.on("exit", () => {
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