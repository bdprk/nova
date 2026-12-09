/**
 * Upgrade-path test.
 *
 * An install that predates multi-account support keeps its database, workspace
 * and policy directly under `data/`. After the shard split those files are
 * invisible, so the first account created has to adopt them. This boots a real
 * server over such a layout and checks that the first account sees the old
 * conversation while a second account does not.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";

const root = process.cwd();
const dataDir = mkdtempSync(join(tmpdir(), "nova-adopt-e2e-"));
const piDir = mkdtempSync(join(tmpdir(), "nova-adopt-pi-"));
const seedScript = join(root, "scripts", ".seed-legacy.mjs");
const port = 4500 + Math.floor(Math.random() * 90);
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
    NOVA_CHANNELS_AUTOSTART: "false",
    NOVA_SANDBOX: "none",
    NOVA_MEMORY_VECTORS: "lexical",
    PI_AGENT_DIR: piDir,
  },
  stdio: ["ignore", "pipe", "pipe"],
});

let log = "";
child.stdout.on("data", (chunk) => (log += chunk));
child.stderr.on("data", (chunk) => (log += chunk));

let failures = 0;
let checks = 0;
function check(name, actual, expected) {
  checks += 1;
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}  (${JSON.stringify(actual)} vs ${JSON.stringify(expected)})`);
}

function jar() {
  const cookies = new Map();
  return {
    header: () => [...cookies].map(([k, v]) => `${k}=${v}`).join("; "),
    absorb(response) {
      for (const line of response.headers.getSetCookie?.() ?? []) {
        const [pair] = line.split(";");
        const eq = pair.indexOf("=");
        if (eq > 0) cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
      }
    },
  };
}

async function call(jarRef, path, init = {}) {
  const headers = { ...(init.headers || {}) };
  if (init.body !== undefined) headers["content-type"] = "application/json";
  if (jarRef.header()) headers.cookie = jarRef.header();
  if (init.csrf) headers["x-nova-csrf"] = init.csrf;
  const response = await fetch(`${base}${path}`, { ...init, headers, redirect: "manual" });
  jarRef.absorb(response);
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
  // Build the pre-upgrade layout by hand: a single database plus a workspace,
  // with no `users/` directory at all.
  mkdirSync(join(dataDir, "workspace"), { recursive: true });
  writeFileSync(join(dataDir, "workspace", "legacy-note.md"), "kept from before the split");
  writeFileSync(
    seedScript,
    `
    import { AgentHost } from "../src/host.ts";
    const host = await AgentHost.open(${JSON.stringify({
      dataDir,
      workspaceDir: join(dataDir, "workspace"),
      host: "127.0.0.1",
      port,
      thinkingLevel: "off",
      displayName: "legacy",
      allowPrivateFetch: false,
      piAgentDir: piDir,
      sandbox: "none",
      sandboxImage: "alpine:3.20",
      sandboxNetwork: "deny",
      sandboxTimeoutSeconds: 60,
      memoryVectors: "lexical",
      embeddingDim: 1536,
      channelAutoStart: false,
      logEvents: false,
      trustProxy: false,
      schedulerIntervalMs: 60000,
    })});
    await host.addMemory("Legacy marker: the deploy target was a VPS.", ["legacy"], { kind: "fact" });
    await host.close();
    `,
  );
  const seed = spawn(
    process.execPath,
    ["--import", "tsx", seedScript],
    {
      cwd: root,
      env: {
        ...process.env,
        PI_AGENT_DIR: piDir,
        OPENAI_API_KEY: "seed-only",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let seedLog = "";
  seed.stdout.on("data", (chunk) => (seedLog += chunk));
  seed.stderr.on("data", (chunk) => (seedLog += chunk));
  const seedCode = await new Promise((resolve) => seed.on("close", resolve));
  check("legacy install seeded", seedCode, 0);
  check("legacy database exists", existsSync(join(dataDir, "nova.sqlite")), true);

  let ready = false;
  for (let i = 0; i < 200; i += 1) {
    try {
      if ((await fetch(`${base}/api/health`)).ok) {
        ready = true;
        break;
      }
    } catch {
      // still booting
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  if (!ready) throw new Error(`server never became ready\n${log}${seedLog}`);

  const first = jar();
  const firstReg = await call(first, "/api/auth/register", {
    method: "POST",
    body: JSON.stringify({ username: "owner", displayName: "Owner", password: "hunter2hunter2" }),
  });
  check("first account registers", firstReg.status, 201);
  check("legacy database moved into the first shard", existsSync(join(dataDir, "nova.sqlite")), false);

  const modelSave = await call(first, "/api/admin/model", {
    method: "PUT",
    csrf: firstReg.body?.csrf,
    body: JSON.stringify({ provider: "openrouter", model: "deepseek/deepseek-chat", apiKey: "sk-or-v1-smoke-test-key" }),
  });
  check("model saves", modelSave.status, 200);

  const boot = await call(first, "/api/bootstrap");
  check("first account boots", boot.status, 200);
  const memory = await call(first, "/api/memory");
  const texts = (memory.body?.items ?? []).map((item) => item.text);
  check("legacy memory is visible", texts.some((text) => text.includes("Legacy marker")), true);

  const ws = await call(first, "/api/workspace");
  const names = (ws.body?.entries ?? []).map((entry) => entry.name);
  check("legacy workspace is visible", names.includes("legacy-note.md"), true);

  const second = jar();
  const secondReg = await call(second, "/api/auth/register", {
    method: "POST",
    body: JSON.stringify({ username: "guest", displayName: "Guest", password: "hunter2hunter2" }),
  });
  check("second account registers", secondReg.status, 201);

  const secondBoot = await call(second, "/api/bootstrap");
  check("second account boots", secondBoot.status, 200);
  const secondMemory = await call(second, "/api/memory");
  const secondTexts = (secondMemory.body?.items ?? []).map((item) => item.text);
  check(
    "second account does not inherit the legacy memory",
    secondTexts.some((text) => text.includes("Legacy marker")),
    false,
  );
  const secondWs = await call(second, "/api/workspace");
  const secondNames = (secondWs.body?.entries ?? []).map((entry) => entry.name);
  check("second account does not inherit the legacy workspace", secondNames.includes("legacy-note.md"), false);
} finally {
  child.kill("SIGKILL");
  rmSync(seedScript, { force: true });
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(piDir, { recursive: true, force: true });
      break;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}

if (failures > 0) {
  console.error(`\n${failures} of ${checks} checks failed`);
  process.exit(1);
}
console.log(`\n${checks}/${checks} checks passed`);
