/**
 * End-to-end upload test.
 *
 * The drag-and-drop path is only real if the received bytes land in the
 * workspace, keep their name, and come back readable through the same file API
 * the agent uses. This boots a server, registers, posts a multipart body the
 * way the browser's FormData does, and reads the file back.
 *
 * Run:  node --import tsx scripts/test-upload.mjs
 */
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";

const freePort = () =>
  new Promise((resolve) => {
    const probe = createServer();
    probe.listen(0, "127.0.0.1", () => {
      const chosen = probe.address().port;
      probe.close(() => resolve(chosen));
    });
  });

const root = process.cwd();
const dataDir = mkdtempSync(join(tmpdir(), "nova-upload-"));
const piDir = mkdtempSync(join(tmpdir(), "nova-upload-pi-"));
const port = await freePort();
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
    NOVA_MEMORY_VECTORS: "off",
    NOVA_PROVIDER: "openai",
    NOVA_MODEL: "test-model",
    NOVA_API_KEY: "{{SECRET_upl9a2kf}}",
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
  if (init.body !== undefined && !(init.body instanceof FormData)) headers["content-type"] = "application/json";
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
    body: JSON.stringify({ username: "owner", password: "{{SECRET_upl3b8zq}}" }),
  });
  check("owner registers", registered.status, 201);
  const csrf = registered.body?.csrf;

  const text = "pricing landed at 12% annual";
  const form = new FormData();
  form.append("path", "uploads/2026-12-09/pricing.txt");
  form.append("file", new Blob([text], { type: "text/plain" }), "pricing.txt");
  const uploaded = await call(owner, "/api/workspace/upload", { method: "POST", csrf, body: form });
  check("the drop is accepted", uploaded.status, 201);
  check("the file keeps its name", uploaded.body?.name, "pricing.txt");
  check("the path is workspace-relative", uploaded.body?.path, "uploads/2026-12-09/pricing.txt");
  check("the bytes are counted", uploaded.body?.bytes, text.length);

  const read = await call(owner, "/api/workspace/file?path=uploads/2026-12-09/pricing.txt");
  check("the file reads back through the agent API", read.status, 200);
  check("the content is intact", read.body?.text, text);

  // A dropped binary must not be treated as text.
  const binary = new Uint8Array([0, 1, 2, 3, 255]);
  const binaryForm = new FormData();
  binaryForm.append("path", "uploads/2026-12-09/blob.bin");
  binaryForm.append("file", new Blob([binary]), "blob.bin");
  const binUpload = await call(owner, "/api/workspace/upload", { method: "POST", csrf, body: binaryForm });
  check("a binary drop is accepted", binUpload.status, 201);
  check("binary content is not echoed as text", binUpload.body?.text, undefined);

  // Path traversal is refused at the containment boundary.
  const escape = new FormData();
  escape.append("path", "../outside.txt");
  escape.append("file", new Blob(["x"]), "outside.txt");
  const escaped = await call(owner, "/api/workspace/upload", { method: "POST", csrf, body: escape });
  check("a traversal path is refused", escaped.status, 400);

  // Without a path the request is incomplete, not a silent default.
  const noPath = new FormData();
  noPath.append("file", new Blob(["x"]), "x.txt");
  const missing = await call(owner, "/api/workspace/upload", { method: "POST", csrf, body: noPath });
  check("a drop without a path is refused", missing.status, 400);
} catch (error) {
  console.error("UPLOAD TEST CRASHED", error);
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