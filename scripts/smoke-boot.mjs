/**
 * Boot smoke test for the multi-account server.
 *
 * Starts a real server on a temporary data directory, registers the first
 * account, and checks that the account-scoped bootstrap and two writes work
 * with the cookie session and CSRF header the browser uses.
 */
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";

const root = process.cwd();
const dataDir = mkdtempSync(join(tmpdir(), "nova-boot-"));
// An empty pi directory plus a scrubbed environment forces the "fresh install
// with no model" path, so the setup flow is exercised on every run.
const piDir = mkdtempSync(join(tmpdir(), "nova-pi-"));
mkdirSync(piDir, { recursive: true });
const port = 4397;
const base = `http://127.0.0.1:${port}`;
const password = "hunter2hunter2";

const env = {
  ...process.env,
  NOVA_PORT: String(port),
  NOVA_DATA_DIR: dataDir,
    // Tests must not read the operator runtime file; its paths would win over
    // the throwaway directory this script chose.
    NOVA_RUNTIME_SETTINGS_PATH: `${dataDir}/runtime.json`,
  NOVA_CHANNELS_AUTOSTART: "false",
  NOVA_SANDBOX: "none",
  NOVA_MEMORY_VECTORS: "lexical",
  PI_AGENT_DIR: piDir,
};
for (const key of [
  "OPENROUTER_API_KEY",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "DEEPSEEK_API_KEY",
  "GOOGLE_API_KEY",
  "GEMINI_API_KEY",
  "NOVA_PROVIDER",
  "NOVA_MODEL",
  "NOVA_BASE_URL",
  "NOVA_API_KEY",
]) {
  delete env[key];
}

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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

try {
  let health;
  for (let i = 0; i < 160; i += 1) {
    try {
      const probe = await fetch(`${base}/api/health`);
      if (probe.ok) {
        health = await probe.json();
        break;
      }
    } catch {}
    await sleep(250);
  }
  if (!health) throw new Error(`no boot\n${log}`);
  console.log("health:", JSON.stringify(health));

  const manifest = await fetch(`${base}/manifest.webmanifest`);
  const manifestType = manifest.headers.get("content-type") ?? "";
  const manifestBody = await manifest.json();
  console.log("manifest:", manifest.status, manifestType, manifestBody.short_name);
  if (manifest.status !== 200 || !manifestType.includes("application/manifest+json")) {
    throw new Error("manifest is not served as application/manifest+json");
  }

  const worker = await fetch(`${base}/sw.js`);
  console.log("service worker:", worker.status, worker.headers.get("content-type"));
  if (worker.status !== 200) throw new Error("service worker is not served");

  const index = await (await fetch(`${base}/`)).text();
  if (!index.includes('rel="manifest"')) throw new Error("index.html does not link the manifest");

  const anonymous = await call("/api/bootstrap");
  console.log("anonymous bootstrap:", anonymous.status);
  if (anonymous.status !== 401) throw new Error("bootstrap should require a session");

  const reg = await call("/api/auth/register", {
    method: "POST",
    body: JSON.stringify({ username: "admin", password }),
  });
  console.log("register:", reg.status, reg.body?.user?.role);
  if (reg.status !== 201) throw new Error(JSON.stringify(reg.body));
  const csrf = reg.body.csrf;

  const boot = await call("/api/bootstrap");
  if (boot.status !== 503 || boot.body?.code !== "model_not_configured") {
    throw new Error(`fresh install should answer 503 model_not_configured, got ${boot.status}`);
  }
  console.log("fresh bootstrap:", boot.status, boot.body?.code);
  console.log("bootstrap keys:", Object.keys(boot.body ?? {}).join(","));
  console.log("storage:", boot.body?.health?.storage);
  console.log("conversations:", boot.body?.conversations?.length);

  const modelState = await call("/api/admin/model", {}, csrf);
  console.log("model ready:", modelState.body?.ready, "|", modelState.body?.model?.provider ?? "unset");
  if (!modelState.body?.ready) {
    const saved = await call(
      "/api/admin/model",
      {
        method: "PUT",
        body: JSON.stringify({
          provider: "openrouter",
          model: "deepseek/deepseek-chat",
          apiKey: "sk-or-v1-smoke-test-key",
        }),
      },
      csrf,
    );
    console.log("model saved:", saved.status, "ready:", saved.body?.ready);
    if (saved.status !== 200 || !saved.body?.ready) throw new Error(JSON.stringify(saved.body));
    const reboot = await call("/api/bootstrap");
    if (reboot.status !== 200) throw new Error("bootstrap did not recover after model setup");
    console.log("model source:", reboot.body?.health?.source);
  }

  const created = await call(
    "/api/conversations",
    { method: "POST", body: JSON.stringify({ title: "nova smoke" }) },
    csrf,
  );
  console.log("create conversation:", created.status, created.body?.conversation?.title);

  const memory = await call(
    "/api/memory",
    { method: "POST", body: JSON.stringify({ text: "Nova boots with sharded documents" }) },
    csrf,
  );
  console.log("create memory:", memory.status);

  console.log("console log lines:", log.split("\n").filter((line) => line.includes("[nova]")).slice(0, 3).join(" | "));
} catch (error) {
  console.error("FATAL", error);
  console.error(log.slice(-3000));
  process.exitCode = 1;
} finally {
  child.kill();
  await sleep(900);
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(piDir, { recursive: true, force: true });
}
