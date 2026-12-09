/**
 * End-to-end: a delegated tool outside the grant is blocked, not approved.
 *
 * The default grant is read-only. A receiver that calls `run_command` anyway
 * must hit a guard block before policy or approval can allow it: the grant is
 * the caller's boundary, not a suggestion in a prompt.
 *
 * Run:  node --import tsx scripts/test-handoff-grant.mjs
 */
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";

const root = process.cwd();
const dataDir = mkdtempSync(join(tmpdir(), "nova-hog-"));
const piDir = mkdtempSync(join(tmpdir(), "nova-hog-pi-"));
const port = 5500 + Math.floor(Math.random() * 90);
const base = `http://127.0.0.1:${port}`;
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
    NOVA_API_KEY: "{{SECRET_grant1}}",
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
    body: JSON.stringify({ username: "owner", password: "{{SECRET_grant2}}" }),
  });
  const csrf = registered.body?.csrf;
  await call(owner, "/api/admin/model", { method: "PUT", csrf, body: JSON.stringify({ provider: "openai", model: "test-model" }) });
  const sable = await call(owner, "/api/bots", { method: "POST", csrf, body: JSON.stringify({ name: "Sable", identity: "editor", delegate: true }) });
  const atlas = await call(owner, "/api/bots", { method: "POST", csrf, body: JSON.stringify({ name: "Atlas", identity: "operator" }) });
  const chat = await call(owner, "/api/conversations", { method: "POST", csrf, body: JSON.stringify({ title: "Grant desk" }) });
  const conversationId = chat.body?.conversation?.id;
  await call(owner, `/api/conversations/${conversationId}/bot`, { method: "PUT", csrf, body: JSON.stringify({ botId: sable.body?.bot?.id }) });

  const asked = await call(owner, `/api/conversations/${conversationId}/ask`, {
    method: "POST",
    csrf,
    body: JSON.stringify({ text: "ask atlas to run a command", timeoutMs: 60_000 }),
  });
  check("the parent still settles", asked.status, 200);

  const receiverTurn = seen.find((body) => body.includes("You were asked by"));
  check("the receiver got the task", Boolean(receiverTurn), true);
  const second = seen.filter((body) => body.includes("You were asked by")).at(-1) ?? "";
  check("the refused call is reported to the receiver", second.includes("outside this delegated task's grant"), true);

  const approvals = await call(owner, "/api/approvals");
  const commandApproval = (approvals.body?.items ?? []).some((item) => item.tool === "run_command" && item.status === "pending");
  check("no approval was minted for an out-of-grant tool", commandApproval, false);

  const handoffs = await call(owner, "/api/handoffs");
  const row = (handoffs.body?.items ?? []).find((item) => item.toBotId === atlas.body?.bot?.id);
  check("the handoff still finishes", row?.status, "done");
} catch (error) {
  console.error("GRANT TEST CRASHED", error);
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