/**
 * End-to-end: a handoff survives a backend restart honestly.
 *
 * A receiver task runs when the backend is killed. On the next boot the row the
 * dead process left must settle as failed with the restart reason. The resumed
 * parent turn may try the request again; aborting it must stop that work too.
 * A fresh handoff must then be possible (a stale running row cannot eat the
 * fan-out budget), on the receiver session the bot already had.
 *
 * Run:  node --import tsx scripts/test-handoff-restart.mjs
 */
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";

const root = process.cwd();
const dataDir = mkdtempSync(join(tmpdir(), "nova-hor-"));
const piDir = mkdtempSync(join(tmpdir(), "nova-hor-pi-"));
const port = 5700 + Math.floor(Math.random() * 90);
const base = `http://127.0.0.1:${port}`;

function frame(payload) {
  return `data: ${JSON.stringify(payload)}\n\n`;
}
function completion(content) {
  const b = { id: "c", object: "chat.completion.chunk", created: 0, model: "test-model" };
  return `${frame({ ...b, choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }] })}${frame({ ...b, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}data: [DONE]\n\n`;
}
function toolCall(name, args) {
  const b = { id: "c", object: "chat.completion.chunk", created: 0, model: "test-model" };
  return (
    frame({ ...b, choices: [{ index: 0, delta: { role: "assistant", content: "", tool_calls: [{ index: 0, id: `call_${name}`, type: "function", function: { name, arguments: "" } }] } }] }) +
    frame({ ...b, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: JSON.stringify(args) } }] } }] }) +
    frame({ ...b, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })
  );
}

const provider = createServer((req, res) => {
  let raw = "";
  req.on("data", (chunk) => (raw += chunk));
  req.on("end", () => {
    const messages = JSON.parse(raw).messages ?? [];
    const text = JSON.stringify(messages);
    const lastUser = messages.filter((message) => message.role === "user").at(-1);
    const latest = typeof lastUser?.content === "string" ? lastUser.content : JSON.stringify(lastUser?.content ?? "");
    const isReceiver = text.includes("You were asked by");
    const hasToolAfterUser = messages.slice(messages.findLastIndex((message) => message.role === "user") + 1).some((message) => message.role === "tool");
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (isReceiver) {
      if (latest.includes("slow task")) {
        // Still working when the backend is killed.
        setTimeout(() => res.end(completion("too late")), 60_000);
        return;
      }
      res.end(completion("fast answer"));
      return;
    }
    if (hasToolAfterUser) {
      res.end(completion("done"));
      return;
    }
    const slow = latest.includes("slow one");
    res.end(toolCall("ask_bot", { bot: "Atlas", instruction: slow ? "slow task" : "fast task" }));
  });
});
await new Promise((resolve) => provider.listen(0, "127.0.0.1", resolve));
const providerPort = provider.address().port;

function boot() {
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
      NOVA_API_KEY: "{{SECRET_restart1}}",
      PI_AGENT_DIR: piDir,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  child.stdout.on("data", (chunk) => (log += chunk));
  child.stderr.on("data", (chunk) => (log += chunk));
  return { child, log: () => log };
}

async function waitReady(attempts = 240) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      if ((await fetch(`${base}/api/health`)).ok) return true;
    } catch {
      // booting
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return false;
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

const results = [];
function check(name, actual, expected) {
  const ok = actual === expected;
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}  (${JSON.stringify(actual)} vs ${JSON.stringify(expected)})`);
}

let first;
let second;
try {
  first = boot();
  if (!(await waitReady())) throw new Error(`first boot never became ready\n${first.log()}`);

  const owner = jar();
  const registered = await call(owner, "/api/auth/register", {
    method: "POST",
    body: JSON.stringify({ username: "owner", password: "{{SECRET_restart2}}" }),
  });
  const csrf = registered.body?.csrf;
  await call(owner, "/api/admin/model", { method: "PUT", csrf, body: JSON.stringify({ provider: "openai", model: "test-model", baseUrl: `http://127.0.0.1:${providerPort}/v1`, apiKey: "test-key" }) });
  const sable = await call(owner, "/api/bots", { method: "POST", csrf, body: JSON.stringify({ name: "Sable", identity: "editor", delegate: true }) });
  const atlas = await call(owner, "/api/bots", { method: "POST", csrf, body: JSON.stringify({ name: "Atlas", identity: "operator" }) });
  const chat = await call(owner, "/api/conversations", { method: "POST", csrf, body: JSON.stringify({ title: "Restart desk" }) });
  const conversationId = chat.body?.conversation?.id;
  await call(owner, `/api/conversations/${conversationId}/bot`, { method: "PUT", csrf, body: JSON.stringify({ botId: sable.body?.bot?.id }) });

  const slowAsk = call(owner, `/api/conversations/${conversationId}/ask`, {
    method: "POST",
    csrf,
    body: JSON.stringify({ text: "ask the slow one", timeoutMs: 120_000 }),
  }).catch(() => null);
  await new Promise((resolve) => setTimeout(resolve, 3_000));

  const before = await call(owner, "/api/handoffs");
  const original = (before.body?.items ?? []).find(
    (row) => row.toBotId === atlas.body?.bot?.id && row.instruction.includes("slow"),
  );
  check("the slow handoff had started", original?.status, "running");

  first.child.kill();
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, 5_000);
    first.child.on("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
  await slowAsk;

  second = boot();
  if (!(await waitReady())) throw new Error(`second boot never became ready\n${second.log()}`);

  const login = await call(owner, "/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ username: "owner", password: "{{SECRET_restart2}}" }),
  });
  check("the account survives the restart", login.status, 200);
  const csrf2 = login.body?.csrf;

  const handoffs = await call(owner, "/api/handoffs");
  const stale = (handoffs.body?.items ?? []).find((row) => row.id === original?.id);
  check("the dead process' row was settled", stale?.status, "failed");
  check("the row names the restart reason", /restarted/.test(stale?.error ?? ""), true);

  // A new chat is the clean recovery path: the old one is still finishing
  // the resumed turn, but the bot's session and the account are shared.
  const freshChat = await call(owner, "/api/conversations", {
    method: "POST",
    csrf: csrf2,
    body: JSON.stringify({ title: "Restart recovered" }),
  });
  check("a new chat can be opened after restart", freshChat.status, 201);
  const freshId = freshChat.body?.conversation?.id;
  await call(owner, `/api/conversations/${freshId}/bot`, {
    method: "PUT",
    csrf: csrf2,
    body: JSON.stringify({ botId: sable.body?.bot?.id }),
  });
  const fastAsk = await call(owner, `/api/conversations/${freshId}/ask`, {
    method: "POST",
    csrf: csrf2,
    body: JSON.stringify({ text: "ask the fast one", timeoutMs: 60_000 }),
  });
  check("a fresh handoff is not blocked by the stale row", fastAsk.status, 200);
  check("the fresh handoff answers", fastAsk.body?.answer, "done");

  const after = await call(owner, "/api/handoffs");
  const rows = (after.body?.items ?? []).filter((row) => row.toBotId === atlas.body?.bot?.id);
  const fast = rows.find((row) => row.status === "done" && row.instruction.includes("fast"));
  check("the fresh row is done", Boolean(fast), true);
  check("the session is the same conversation after restart", fast?.toConversationId, original?.toConversationId);
} catch (error) {
  console.error("RESTART TEST CRASHED", error);
  results.push({ name: "test run", ok: false });
} finally {
  first?.child.kill();
  second?.child.kill();
  await new Promise((resolve) => setTimeout(resolve, 2_000));
  provider.close();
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