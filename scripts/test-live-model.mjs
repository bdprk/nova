/**
 * Real model round trip.
 *
 * Boots a throwaway nova against a provider that actually answers, registers an
 * account, holds two turns of a conversation, and checks that nova stored both
 * sides. It is the only check that proves a hosted or local model works end to
 * end; every other suite stubs the provider.
 *
 *   NOVA_LIVE_BASE_URL=http://127.0.0.1:11434/v1 NOVA_LIVE_MODEL=qwen2.5:3b \
 *   NOVA_LIVE_PROVIDER=ollama node scripts/test-live-model.mjs
 *
 * Without NOVA_LIVE_BASE_URL it skips, so `npm test` stays offline-safe.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";

const baseUrl = process.env.NOVA_LIVE_BASE_URL ?? "";
const model = process.env.NOVA_LIVE_MODEL ?? "";
const provider = process.env.NOVA_LIVE_PROVIDER ?? "ollama";
if (!baseUrl || !model) {
  console.log("SKIP  set NOVA_LIVE_BASE_URL and NOVA_LIVE_MODEL to run a real turn.");
  process.exit(0);
}

const root = process.cwd();
const dataDir = mkdtempSync(join(tmpdir(), "nova-live-"));
const piDir = mkdtempSync(join(tmpdir(), "nova-live-pi-"));
const workspaceDir = mkdtempSync(join(tmpdir(), "nova-live-ws-"));
const port = 4800 + Math.floor(Math.random() * 90);
const base = `http://127.0.0.1:${port}`;

const child = spawn(process.execPath, ["--import", "tsx", join(root, "src/server.ts")], {
  cwd: root,
  env: {
    ...process.env,
    NOVA_PORT: String(port),
    NOVA_DATA_DIR: dataDir,
    // Tests must not read the operator runtime file; its paths would win over
    // the throwaway directory this script chose.
    NOVA_RUNTIME_SETTINGS_PATH: `${dataDir}/runtime.json`,
    NOVA_WORKSPACE: workspaceDir,
    NOVA_CHANNELS_AUTOSTART: "false",
    NOVA_SANDBOX: "none",
    NOVA_MEMORY_VECTORS: "off",
    NOVA_PROVIDER: provider,
    NOVA_MODEL: model,
    NOVA_BASE_URL: baseUrl,
    NOVA_API_KEY: process.env.NOVA_LIVE_API_KEY ?? "local",
    PI_AGENT_DIR: piDir,
  },
  stdio: ["ignore", "pipe", "pipe"],
});
let log = "";
child.stdout.on("data", (chunk) => (log += chunk));
child.stderr.on("data", (chunk) => (log += chunk));

const results = [];
function check(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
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
  const text = await response.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = { raw: text };
  }
  return { status: response.status, body };
}

try {
  let ready = false;
  for (let attempt = 0; attempt < 240; attempt += 1) {
    try {
      const probe = await fetch(`${base}/api/health`);
      if (probe.ok) {
        ready = true;
        break;
      }
    } catch {
      // still booting
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  if (!ready) throw new Error(`server never became ready\n${log}`);

  const session = jar();
  const registered = await call(session, "/api/auth/register", {
    method: "POST",
    body: JSON.stringify({ username: "live", password: "live-model-pass-1", displayName: "Live" }),
  });
  check("the account registers", registered.status, 201);
  const csrf = registered.body?.csrf;

  const chat = await call(session, "/api/conversations", {
    method: "POST",
    csrf,
    body: JSON.stringify({ title: "Live model" }),
  });
  check("a conversation opens", chat.status, 201);
  const conversationId = chat.body?.conversation?.id;

  const first = await call(session, `/api/conversations/${conversationId}/ask`, {
    method: "POST",
    csrf,
    body: JSON.stringify({ text: "用一句中文回答：你收到了吗？", timeoutMs: 120_000 }),
  });
  check("the real model answers", first.status, 200);
  check("the answer is not empty", (first.body?.answer ?? "").trim().length > 0, true);
  console.log(`      answer: ${JSON.stringify((first.body?.answer ?? "").slice(0, 120))}`);

  const second = await call(session, `/api/conversations/${conversationId}/ask`, {
    method: "POST",
    csrf,
    body: JSON.stringify({ text: "我刚才问了你什么？", timeoutMs: 120_000 }),
  });
  check("the second turn also answers", second.status, 200);

  const transcript = await fetch(`${base}/api/conversations/${conversationId}/timeline?limit=500`, {
    headers: { cookie: session.header() },
  });
  const detail = await transcript.json();
  const items = Array.isArray(detail?.items) ? detail.items : [];
  check("two user turns are stored", detail?.counts?.user, 2);
  check("two assistant turns are stored", detail?.counts?.assistant, 2);
  check("the assistant text is persisted", (items.find((item) => item.role === "assistant")?.detail ?? "").length > 0, true);
} catch (error) {
  console.error("Live model test failed:", error instanceof Error ? error.message : String(error));
  console.error(log.slice(-3000));
  process.exitCode = 1;
} finally {
  child.kill();
  await new Promise((resolve) => setTimeout(resolve, 600));
  for (const dir of [dataDir, piDir, workspaceDir]) rmSync(dir, { recursive: true, force: true });
  const failed = results.filter((entry) => !entry.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  if (failed.length > 0) {
    console.log(`failed: ${failed.map((entry) => entry.name).join(", ")}`);
    process.exitCode = 1;
  }
}
