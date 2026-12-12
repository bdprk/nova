/**
 * End-to-end: cancelling the caller cancels the receiver.
 *
 * A delegated turn can outlive the person's attention. Aborting the caller's
 * conversation must abort the receiver's session too, and settle the audit row
 * as `cancelled` — otherwise the receiver keeps spending on a task nobody will
 * read. The stub here never answers the receiver, so without propagation the
 * parent would sit on the full handoff timeout; with it, the abort wins.
 *
 * Run:  node --import tsx scripts/test-handoff-cancel.mjs
 */
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";

const root = process.cwd();
const dataDir = mkdtempSync(join(tmpdir(), "nova-hoc-"));
const piDir = mkdtempSync(join(tmpdir(), "nova-hoc-pi-"));
const port = 5200 + Math.floor(Math.random() * 90);
const base = `http://127.0.0.1:${port}`;
const seen = [];

function frame(payload) {
  return `data: ${JSON.stringify(payload)}\n\n`;
}
function completion(content) {
  const b = { id: "c", object: "chat.completion.chunk", created: 0, model: "test-model" };
  return `${frame({ ...b, choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }] })}${
    frame({ ...b, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })
  }data: [DONE]\n\n`;
}

const provider = createServer((req, res) => {
  let raw = "";
  req.on("data", (chunk) => (raw += chunk));
  req.on("end", () => {
    seen.push({ body: raw });
    const messages = JSON.parse(raw).messages ?? [];
    const text = JSON.stringify(messages);
    const isReceiver = text.includes("You were asked by");
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (isReceiver) {
      // Takes four seconds, which is long enough to abort mid-run but short
      // enough that a failed cascade still lets the test finish.
      setTimeout(() => {
        res.end(completion("the receiver's late answer"));
      }, 4_000);
      return;
    }
    if (seen.length === 1) {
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
                  { index: 0, function: { arguments: JSON.stringify({ bot: "Atlas", instruction: "a long research task" }) } },
                ],
              },
            },
          ],
        }),
      );
      res.write(frame({ ...b, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }));
      res.write(frame({ ...b, choices: [], usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 } }));
      res.end("data: [DONE]\n\n");
      return;
    }
    res.end(completion("any reply"));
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
    NOVA_API_KEY: "{{SECRET_hoc6k2r}}",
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
    body: JSON.stringify({ username: "owner", password: "{{SECRET_hoc9f4z}}" }),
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
    body: JSON.stringify({ name: "Sable", identity: "editor", color: "#7c3aed", delegate: true }),
  });
  const atlas = await call(owner, "/api/bots", {
    method: "POST",
    csrf,
    body: JSON.stringify({ name: "Atlas", identity: "researcher", color: "#0f766e" }),
  });
  const chat = await call(owner, "/api/conversations", {
    method: "POST",
    csrf,
    body: JSON.stringify({ title: "Cancel desk" }),
  });
  const conversationId = chat.body?.conversation?.id;
  await call(owner, `/api/conversations/${conversationId}/bot`, {
    method: "PUT",
    csrf,
    body: JSON.stringify({ botId: sable.body?.bot?.id }),
  });

  const askPromise = call(owner, `/api/conversations/${conversationId}/ask`, {
    method: "POST",
    csrf,
    body: JSON.stringify({ text: "ask atlas for a long research", timeoutMs: 120_000 }),
  });
  // Let the handoff start, then stop the caller.
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  const aborted = await call(owner, `/api/conversations/${conversationId}/abort`, {
    method: "POST",
    csrf,
    body: JSON.stringify({}),
  });
  check("the caller is aborted", aborted.status, 200);

  const ask = await askPromise;
  check("the parent run settles aborted", ask.status, 200);
  const handoffs = await call(owner, "/api/handoffs");
  const row = (handoffs.body?.items ?? []).find((item) => item.toBotId === atlas.body?.bot?.id);
  check("the handoff row exists", Boolean(row), true);
  check("the handoff settles cancelled", row?.status, "cancelled");

  const messages = await call(owner, `/api/conversations/${conversationId}/messages?limit=40`);
  const cards = (messages.body?.entries ?? []).filter((entry) => entry.kind === "app.handoff");
  check("the card settles cancelled", cards.at(-1)?.data?.status, "cancelled");
} catch (error) {
  console.error("CANCEL TEST CRASHED", error);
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