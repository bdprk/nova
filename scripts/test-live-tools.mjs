/**
 * Real-model durable-approval regression.
 *
 * Unlike `test-live-model.mjs`, which proves a plain answer, this one drives the
 * tool path: a real provider is asked to call `remember` and then `edit_file`.
 * The edit parks on a durable approval; the server is killed while parked, a
 * fresh process is started on the same data directory, and the approval is
 * decided there. The run must resume, write the file, record the memory and
 * charge the ledger.
 *
 *   NOVA_LIVE_BASE_URL=http://127.0.0.1:3425/v1 \
 *   NOVA_LIVE_MODEL=codearts/deepseek-v4.1-flash-1017 \
 *   NOVA_LIVE_PROVIDER=magpie \
 *   NOVA_LIVE_API_KEY=... \
 *   node scripts/test-live-tools.mjs
 *
 * Without NOVA_LIVE_BASE_URL and NOVA_LIVE_MODEL it skips, so the ordinary
 * suite stays offline-safe.
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";

const baseUrl = process.env.NOVA_LIVE_BASE_URL ?? "";
const model = process.env.NOVA_LIVE_MODEL ?? "";
const provider = process.env.NOVA_LIVE_PROVIDER ?? "magpie";
if (!baseUrl || !model) {
  console.log("SKIP  set NOVA_LIVE_BASE_URL and NOVA_LIVE_MODEL to run the live tool turn.");
  process.exit(0);
}

const root = process.cwd();
const dataDir = mkdtempSync(join(tmpdir(), "nova-live-tools-"));
const piDir = mkdtempSync(join(tmpdir(), "nova-live-tools-pi-"));
const workspaceDir = mkdtempSync(join(tmpdir(), "nova-live-tools-ws-"));
mkdirSync(piDir, { recursive: true });
const port = 5000 + Math.floor(Math.random() * 80);
const base = `http://127.0.0.1:${port}`;
const password = "{{SECRET_livetools}}";
const username = "live-tools";
const nonce = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
const marker = `LIVE-TOOLS-${nonce}`;
const editedText = `approved-by-live-${nonce}`;

const results = [];
function check(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}  (${JSON.stringify(actual)} vs ${JSON.stringify(expected)})`);
}

function boot() {
  const state = { log: "" };
  const child = spawn(process.execPath, ["--import", "tsx", join(root, "src/server.ts")], {
    cwd: root,
    env: {
      ...process.env,
      NOVA_PORT: String(port),
      NOVA_DATA_DIR: dataDir,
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
  child.stdout.on("data", (chunk) => (state.log += chunk));
  child.stderr.on("data", (chunk) => (state.log += chunk));
  return { child, state };
}

async function waitHealthy(server, label) {
  for (let attempt = 0; attempt < 240; attempt += 1) {
    try {
      if ((await fetch(`${base}/api/health`)).ok) return;
    } catch {
      // still booting
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`${label} never became healthy\n${server.state.log.slice(-3000)}`);
}

async function stop(server) {
  if (!server) return;
  server.child.kill("SIGKILL");
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, 8_000);
    server.child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
  await new Promise((resolve) => setTimeout(resolve, 400));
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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let server = boot();
const session = jar();
let csrf = "";
let conversationId = "";

try {
  await waitHealthy(server, "the first server");

  const registered = await call(session, "/api/auth/register", {
    method: "POST",
    body: JSON.stringify({ username, password, displayName: "Live tools" }),
  });
  check("the account registers", registered.status, 201);
  csrf = registered.body?.csrf ?? "";

  const chat = await call(session, "/api/conversations", {
    method: "POST",
    csrf,
    body: JSON.stringify({ title: "Live tools" }),
  });
  check("a conversation opens", chat.status, 201);
  conversationId = chat.body?.conversation?.id ?? "";

  const seeded = await call(session, "/api/workspace/file", {
    method: "PUT",
    csrf,
    body: JSON.stringify({ path: "notes/live.md", text: "before" }),
  });
  check("the file to overwrite exists", seeded.status, 200);

  const prompt = [
    "This is a durable-approval regression test. Follow these steps exactly, in order:",
    `1. Call remember with text "${marker}" and kind "fact".`,
    `2. Call edit_file on notes/live.md, replacing the exact old_text "before" with the exact new_text "${editedText}".`,
    "Do not ask a question. The edit will pause for the owner's approval; that is expected.",
    'After it resumes, reply with exactly "done".',
  ].join("\n");

  // The ask cannot resolve while the edit is parked. Start it, find the
  // approval, then kill the backend instead of waiting for this request.
  void call(session, `/api/conversations/${encodeURIComponent(conversationId)}/ask`, {
    method: "POST",
    csrf,
    body: JSON.stringify({ text: prompt, timeoutMs: 180_000 }),
  }).catch(() => undefined);

  let approval = null;
  for (let attempt = 0; attempt < 180; attempt += 1) {
    const listed = await call(session, "/api/approvals", {}, csrf);
    approval = (listed.body?.items ?? []).find(
      (item) => item.status === "pending" && (item.tool === "edit_file" || item.tool === "write_file"),
    );
    if (approval) break;
    await sleep(500);
  }
  check("the real model asked for a file tool", ["edit_file", "write_file"].includes(approval?.tool), true);
  if (!approval) {
    const page = await call(
      session,
      `/api/conversations/${encodeURIComponent(conversationId)}/messages?limit=50`,
      {},
    );
    const reply = (page.body?.entries ?? [])
      .map((entry) => entry.model?.[0]?.content)
      .flat()
      .find((block) => block?.type === "text");
    console.log("      model reply:", JSON.stringify(reply?.text ?? "").slice(0, 300));
    throw new Error("no file approval appeared; the model did not call the tool");
  }
  const approvalId = approval.id;

  // Kill the process while the tool is parked. The approval and the task are
  // committed, so a fresh process must pick both up.
  await stop(server);
  console.log("      backend killed while the approval was pending");
  server = boot();
  await waitHealthy(server, "the restarted server");

  // The session cookie survives in auth.sqlite, but a fresh login is cleaner
  // and also re-reads the CSRF binding from the restarted process.
  const login = await call(session, "/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ username, password }),
  });
  check("the restarted server accepts the account", login.status, 200);
  csrf = login.body?.csrf ?? csrf;

  const decide = await call(session, `/api/approvals/${encodeURIComponent(approvalId)}/decision`, {
    method: "POST",
    csrf,
    body: JSON.stringify({ allow: true, scope: "once" }),
  });
  check("the approval is decided after the restart", decide.status, 200);

  let file = null;
  let memory = null;
  let page = null;
  for (let attempt = 0; attempt < 180; attempt += 1) {
    file = await call(session, "/api/workspace/file?path=notes%2Flive.md", {}, csrf);
    memory = await call(session, "/api/memory", {}, csrf);
    page = await call(
      session,
      `/api/conversations/${encodeURIComponent(conversationId)}/messages?limit=100`,
      {},
      csrf,
    );
    const wrote = file.body?.text === editedText;
    const remembered = (memory.body?.pending ?? []).some((item) => item.text === marker);
    const answered = (page.body?.entries ?? []).some(
      (entry) =>
        entry.kind === "pi.assistant" &&
        (entry.model?.[0]?.content ?? []).some((block) => block?.type === "text" && String(block.text).length > 0),
    );
    if (wrote && remembered && answered) break;
    await sleep(500);
  }

  check("the resumed run wrote the file", file?.body?.text, editedText);
  check("the resumed run recorded the memory", (memory?.body?.pending ?? []).some((item) => item.text === marker), true);
  check(
    "the resumed run stored a final answer",
    (page?.body?.entries ?? []).some(
      (entry) =>
        entry.kind === "pi.assistant" &&
        (entry.model?.[0]?.content ?? []).some((block) => block?.type === "text" && String(block.text).length > 0),
    ),
    true,
  );
  check(
    "the transcript holds the file tool result",
    (page?.body?.entries ?? []).some(
      (entry) =>
        entry.kind === "pi.tool-result" &&
        (entry.model?.[0]?.toolName === "edit_file" || entry.model?.[0]?.toolName === "write_file"),
    ),
    true,
  );

  const approvals = await call(session, "/api/approvals", {}, csrf);
  const settled = (approvals.body?.items ?? []).find((item) => item.id === approvalId);
  check("the approval is settled as allowed", settled?.status, "allowed");

  const usage = await call(session, "/api/usage", {}, csrf);
  const charge = (usage.body?.ledger?.recent ?? []).find((item) => item.modelId === model);
  check("the live run is charged to the ledger", Boolean(charge), true);
  check("the charge names the chat source", charge?.source, "chat");
  check("the charge records tokens", Number(charge?.totalTokens ?? 0) > 0, true);
} catch (error) {
  console.error("Live tool test failed:", error instanceof Error ? error.message : String(error));
  console.error(server?.state?.log?.slice(-3000) ?? "");
  process.exitCode = 1;
} finally {
  await stop(server);
  for (const dir of [dataDir, piDir, workspaceDir]) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // A leftover temp directory is not a test failure.
    }
  }
  const failed = results.filter((entry) => !entry.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  if (failed.length > 0) {
    console.log(`failed: ${failed.map((entry) => entry.name).join(", ")}`);
    process.exitCode = 1;
  }
}