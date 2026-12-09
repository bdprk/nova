/**
 * Crash-recovery check.
 *
 * Boots a real server, registers an account, writes a conversation and a
 * memory, then kills the process with SIGKILL (no shutdown hooks, no flush) and
 * starts a second process over the same data directory. Everything that was
 * acknowledged with a 2xx must still be there, and nothing may be duplicated.
 */
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";

const root = process.cwd();
const dataDir = mkdtempSync(join(tmpdir(), "nova-crash-"));
const piDir = mkdtempSync(join(tmpdir(), "nova-pi-"));
mkdirSync(piDir, { recursive: true });
const port = 4398;
const base = `http://127.0.0.1:${port}`;
const password = "{{SECRET_9k2mzq7p}}";
let failures = 0;

function check(name, actual, expected) {
  const ok = Object.is(actual, expected);
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}  (${JSON.stringify(actual)} vs ${JSON.stringify(expected)})`);
}

function startServer() {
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
  return { child, getLog: () => log };
}

async function waitForHealth() {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    try {
      const response = await fetch(`${base}/api/health`);
      if (response.ok) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error("server did not become healthy");
}

function session() {
  const cookies = new Map();
  return {
    async call(path, init = {}, csrf) {
      const headers = { ...(init.headers ?? {}) };
      if (init.body !== undefined) headers["content-type"] = "application/json";
      const cookie = [...cookies].map(([key, value]) => `${key}=${value}`).join("; ");
      if (cookie) headers.cookie = cookie;
      if (csrf) headers["x-nova-csrf"] = csrf;
      const response = await fetch(`${base}${path}`, { ...init, headers });
      for (const line of response.headers.getSetCookie?.() ?? []) {
        const [pair] = line.split(";");
        const eq = pair.indexOf("=");
        if (eq > 0) cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
      }
      const text = await response.text();
      return { status: response.status, body: text ? JSON.parse(text) : null };
    },
  };
}

const first = startServer();
let createdId;
try {
  await waitForHealth();
  const client = session();
  const reg = await client.call("/api/auth/register", {
    method: "POST",
    body: JSON.stringify({ username: "admin", password }),
  });
  check("register", reg.status, 201);
  const csrf = reg.body?.csrf;
  await client.call(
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
  const created = await client.call(
    "/api/conversations",
    { method: "POST", body: JSON.stringify({ title: "survives a kill" }) },
    csrf,
  );
  createdId = created.body?.conversation?.id;
  check("conversation created", created.status, 201);
  const memory = await client.call(
    "/api/memory",
    { method: "POST", body: JSON.stringify({ text: "A memory written before the crash" }) },
    csrf,
  );
  check("memory created", memory.status, 201);
} catch (error) {
  console.error("FATAL (first run)", error);
  console.error(first.getLog().slice(-2000));
  failures += 1;
} finally {
  // SIGKILL, not SIGTERM: no shutdown hook runs, so this is a real crash.
  first.child.kill("SIGKILL");
  await new Promise((resolve) => setTimeout(resolve, 800));
}

const second = startServer();
try {
  await waitForHealth();
  const client = session();
  const login = await client.call("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ username: "admin", password }),
  });
  check("login after crash", login.status, 200);
  const csrf = login.body?.csrf;
  const boot = await client.call("/api/bootstrap");
  check("bootstrap after crash", boot.status, 200);
  const conversations = boot.body?.conversations ?? [];
  check("conversation survived", conversations.some((item) => item.id === createdId), true);
  check(
    "conversation is not duplicated",
    conversations.filter((item) => item.title === "survives a kill").length,
    1,
  );
  const memory = await client.call("/api/memory?q=crash");
  const items = memory.body?.items ?? [];
  if (items.length === 0) console.log("memory response:", JSON.stringify(memory.body).slice(0, 400));
  check("memory survived", items.some((item) => String(item.text).includes("before the crash")), true);
  const audit = await client.call("/api/admin/audit?limit=50", {}, csrf);
  check("audit log survived", audit.status, 200);
} catch (error) {
  console.error("FATAL (second run)", error);
  console.error(second.getLog().slice(-2000));
  failures += 1;
} finally {
  second.child.kill();
  await new Promise((resolve) => setTimeout(resolve, 700));
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(piDir, { recursive: true, force: true });
}

console.log(`\n${failures === 0 ? "OK" : `${failures} check(s) failed`}`);
process.exitCode = failures === 0 ? 0 : 1;
