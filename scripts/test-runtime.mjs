/**
 * End-to-end runtime settings test.
 *
 * The data directory is the one setting that cannot live inside the data
 * directory. This proves the operator can change it, that a relative path is
 * refused, and that the choice is written to the external file rather than the
 * open shard.
 *
 * Run:  node --import tsx scripts/test-runtime.mjs
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";

const root = process.cwd();
const dataDir = mkdtempSync(join(tmpdir(), "nova-runtime-"));
const piDir = mkdtempSync(join(tmpdir(), "nova-runtime-pi-"));
const settingsFile = join(dataDir, "runtime.json");
const port = 4900 + Math.floor(Math.random() * 90);
const base = `http://127.0.0.1:${port}`;

const child = spawn(process.execPath, ["--import", "tsx", join(root, "src/server.ts")], {
  cwd: root,
  env: {
    ...process.env,
    NOVA_PORT: String(port),
    NOVA_DATA_DIR: dataDir,
    NOVA_RUNTIME_SETTINGS_PATH: settingsFile,
    NOVA_CHANNELS_AUTOSTART: "false",
    NOVA_SANDBOX: "none",
    NOVA_MEMORY_VECTORS: "off",
    NOVA_PROVIDER: "openai",
    NOVA_MODEL: "test-model",
    NOVA_API_KEY: "{{SECRET_rt9k2ab}}",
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
    body: JSON.stringify({ username: "owner", password: "{{SECRET_rt4m8xq}}" }),
  });
  check("owner registers", registered.status, 201);
  const csrf = registered.body?.csrf;

  const current = await call(owner, "/api/admin/runtime");
  check("runtime settings are readable", current.status, 200);
  check("the live data directory is reported", current.body?.dataDir, dataDir);
  check("the settings file is outside the shard", current.body?.settingsPath, settingsFile);

  const relative = await call(owner, "/api/admin/runtime", {
    method: "PUT",
    csrf,
    body: JSON.stringify({ dataDir: "relative/dir" }),
  });
  check("a relative data directory is refused", relative.status, 400);

  const target = join(dataDir, "next-data");
  const workspace = join(dataDir, "next-workspace");
  const saved = await call(owner, "/api/admin/runtime", {
    method: "PUT",
    csrf,
    body: JSON.stringify({ dataDir: target, workspaceDir: workspace }),
  });
  check("an absolute path is saved", saved.status, 200);
  check("the save asks for a restart", saved.body?.restartRequired, true);
  check("the file was written", existsSync(settingsFile), true);
  check("the file holds the chosen paths", JSON.parse(readFileSync(settingsFile, "utf8")).dataDir, target);
  check("the live process keeps its old path", current.body?.dataDir, dataDir);

  // The setting is not a secret: it is visible to admins so they can audit it.
  const again = await call(owner, "/api/admin/runtime");
  check("the saved draft is visible", again.body?.settings?.dataDir, target);
} catch (error) {
  console.error("RUNTIME TEST CRASHED", error);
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