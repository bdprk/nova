/**
 * New-file writes must honour the write_file approval policy.
 *
 * The tool used to gate only overwrites, so an agent could create a file in
 * the owner's workspace without an approval even though write_file defaults to
 * ask. This drives a real server with a fake model that writes a brand-new
 * file, and checks that an approval surfaces before the file is written.
 */
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";

const root = process.cwd();
const dataDir = mkdtempSync(join(tmpdir(), "nova-newfile-"));
const piDir = mkdtempSync(join(tmpdir(), "nova-newfile-pi-"));
const port = 41000 + Math.floor(Math.random() * 1000);
const base = `http://127.0.0.1:${port}`;

function frame(payload) {
  return `data: ${JSON.stringify(payload)}\n\n`;
}
function completion(content) {
  const b = { id: "c", object: "chat.completion.chunk", created: 0, model: "test-model" };
  return `${frame({ ...b, choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }] })}${
    frame({ ...b, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })
  }${frame({ ...b, choices: [], usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 } })}data: [DONE]\n\n`;
}

let calls = 0;
const provider = createServer((req, res) => {
  calls += 1;
  let raw = "";
  req.on("data", (chunk) => (raw += chunk));
  req.on("end", () => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (calls === 1) {
      const b = { id: "c", object: "chat.completion.chunk", created: 0, model: "test-model" };
      res.write(frame({ ...b, choices: [{ index: 0, delta: { role: "assistant", content: "", tool_calls: [{ index: 0, id: "call_w", type: "function", function: { name: "write_file", arguments: "" } }] } }] }));
      res.write(frame({ ...b, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: JSON.stringify({ path: "fresh/note.txt", content: "hello new file\n" }) } }] } }] }));
      res.write(frame({ ...b, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }));
      res.write(frame({ ...b, choices: [], usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 } }));
      res.end("data: [DONE]\n\n");
      return;
    }
    res.end(completion("done"));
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
    NOVA_API_KEY: "test-key",
    PI_AGENT_DIR: piDir,
  },
  stdio: ["ignore", "pipe", "pipe"],
});
let log = "";
child.stdout.on("data", (chunk) => (log += chunk));
child.stderr.on("data", (chunk) => (log += chunk));

const cookies = new Map();
function cookieHeader() { return [...cookies].map(([k, v]) => `${k}=${v}`).join("; "); }
function absorb(response) {
  for (const line of response.headers.getSetCookie?.() ?? []) {
    const [pair] = line.split(";");
    const eq = pair.indexOf("=");
    if (eq > 0) cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
  }
}
async function call(path, init = {}) {
  const headers = { ...(init.headers ?? {}) };
  if (init.body !== undefined) headers["content-type"] = "application/json";
  const cookie = cookieHeader();
  if (cookie) headers.cookie = cookie;
  if (init.csrf) headers["x-nova-csrf"] = init.csrf;
  const response = await fetch(`${base}${path}`, { ...init, headers });
  absorb(response);
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

const results = [];
function check(name, actual, expected) {
  const ok = actual === expected;
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}  (${JSON.stringify(actual)} vs ${JSON.stringify(expected)})`);
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

try {
  let ready = false;
  for (let i = 0; i < 240; i += 1) {
    try { if ((await fetch(`${base}/api/health`)).ok) { ready = true; break; } } catch {}
    await sleep(250);
  }
  if (!ready) throw new Error(`server never became ready\n${log}`);

  const reg = await call("/api/auth/register", {
    method: "POST",
    body: JSON.stringify({ username: "owner", password: "{{SECRET_9qvk8xw}}" }),
  });
  const csrf = reg.body?.csrf;
  await call("/api/admin/model", {
    method: "PUT",
    csrf,
    body: JSON.stringify({ provider: "openai", model: "test-model", baseUrl: `http://127.0.0.1:${providerPort}/v1`, apiKey: "test-key" }),
  });
  const conv = await call("/api/conversations", { method: "POST", csrf, body: JSON.stringify({ title: "fresh write" }) });
  const id = conv.body?.conversation?.id;
  await call(`/api/conversations/${id}/messages`, {
    method: "POST",
    csrf,
    body: JSON.stringify({ text: "write a fresh file" }),
  });
  await sleep(2500);

  const approvals = await call("/api/approvals");
  const pending = (approvals.body?.items ?? []).filter((item) => item.status === "pending" && item.tool === "write_file");
  check("a new file write surfaces an approval", pending.length, 1);
  const file = join(dataDir, "users", reg.body.user.id, "workspace", "fresh", "note.txt");
  check("the file is not written before approval", existsSync(file), false);
} finally {
  child.kill("SIGTERM");
  await sleep(300);
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(piDir, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} checks passed`);
if (failed > 0) process.exitCode = 1;
