/**
 * API input validation smoke test.
 *
 * Malformed percent-encoding and non-numeric pagination values are client
 * mistakes. They must answer 400 instead of 500 or leaking a storage error
 * into the durable session.
 */
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";

const root = process.cwd();
const dataDir = mkdtempSync(join(tmpdir(), "nova-input-"));
const piDir = mkdtempSync(join(tmpdir(), "nova-pi-"));
mkdirSync(piDir, { recursive: true });
const port = 4421;
const base = `http://127.0.0.1:${port}`;
const password = "{{SECRET_5mxkbe7w}}";

const env = {
  ...process.env,
  NOVA_PORT: String(port),
  NOVA_DATA_DIR: dataDir,
  NOVA_RUNTIME_SETTINGS_PATH: `${dataDir}/runtime.json`,
  NOVA_CHANNELS_AUTOSTART: "false",
  NOVA_SANDBOX: "none",
  NOVA_MEMORY_VECTORS: "lexical",
  PI_AGENT_DIR: piDir,
};
for (const key of [
  "OPENROUTER_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY",
  "DEEPSEEK_API_KEY", "GOOGLE_API_KEY", "GEMINI_API_KEY",
  "NOVA_PROVIDER", "NOVA_MODEL", "NOVA_BASE_URL", "NOVA_API_KEY",
]) delete env[key];

const child = spawn(process.execPath, ["--import", "tsx", join(root, "src/server.ts")], {
  cwd: root,
  env,
  stdio: ["ignore", "pipe", "pipe"],
});
let log = "";
child.stdout.on("data", (chunk) => (log += chunk));
child.stderr.on("data", (chunk) => (log += chunk));

const cookies = new Map();
function cookieHeader() {
  return [...cookies].map(([k, v]) => `${k}=${v}`).join("; ");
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

const results = [];
function check(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}  (${JSON.stringify(actual)} vs ${JSON.stringify(expected)})`);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

try {
  let health;
  for (let i = 0; i < 160; i += 1) {
    try {
      const probe = await fetch(`${base}/api/health`);
      if (probe.ok) { health = await probe.json(); break; }
    } catch {}
    await sleep(250);
  }
  if (!health) throw new Error(`no boot\n${log}`);

  const reg = await call("/api/auth/register", {
    method: "POST",
    body: JSON.stringify({ username: "admin", password }),
  });
  if (reg.status !== 201) throw new Error(JSON.stringify(reg.body));
  const csrf = reg.body.csrf;

  const malformed = await call("/api/bots/%ZZ");
  check("malformed percent-encoding is a 400", malformed.status, 400);
  check("malformed encoding has a clear error", malformed.body?.error, "Malformed URL encoding");

  const badLimit = await call("/api/conversations/1/messages?limit=abc");
  check("non-numeric limit is a 400", badLimit.status, 400);
  check("non-numeric limit has a clear error", badLimit.body?.error, "limit must be a positive integer");

  const badBefore = await call("/api/conversations/1/messages?before=-3");
  check("negative before is a 400", badBefore.status, 400);

  const good = await call("/api/conversations/1/messages?limit=5");
  check("valid pagination still works", good.status, 200);

  const stillHealthy = await call("/api/bots");
  check("session survives rejected inputs", stillHealthy.status, 200);
} finally {
  child.kill("SIGTERM");
  await sleep(300);
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(piDir, { recursive: true, force: true });
}

const failed = results.filter((entry) => !entry.ok).length;
console.log(`\n${results.length - failed}/${results.length} checks passed`);
if (failed > 0) process.exitCode = 1;
