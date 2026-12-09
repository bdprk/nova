/**
 * Guided demo: boots a throwaway instance and walks the product surface over
 * HTTP, printing one line per step. No model key is needed because every step
 * is a durable state write, not a model call.
 *
 *   node scripts/demo.mjs
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";

const root = process.cwd();
const dataDir = mkdtempSync(join(tmpdir(), "nova-demo-"));
const piDir = mkdtempSync(join(tmpdir(), "nova-demo-pi-"));
const port = 4398;
const base = `http://127.0.0.1:${port}`;
const password = "{{SECRET_q7m2xw4t}}";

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

const child = spawn(process.execPath, ["--import", "tsx", join(root, "src/server.ts")], {
  cwd: root,
  env,
  stdio: ["ignore", "pipe", "pipe"],
});
let log = "";
child.stdout.on("data", (chunk) => (log += chunk));
child.stderr.on("data", (chunk) => (log += chunk));

const cookies = new Map();
let csrf;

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

async function call(path, init = {}) {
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
  if (!response.ok) throw new Error(`${path} → ${response.status}: ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : null;
}

function step(index, label, detail) {
  console.log(`${String(index).padStart(2, "0")}. ${label}${detail ? ` — ${detail}` : ""}`);
}

try {
  await waitForHealth();
  step(1, "server booted", base);

  const registered = await call("/api/auth/register", {
    method: "POST",
    body: JSON.stringify({ username: "demo", password }),
  });
  csrf = registered.csrf;
  step(2, "account created", "demo (admin, own shard)");

  // A provider entry is required before a conversation can exist. The demo
  // never calls the model, so a placeholder key is enough.
  await call("/api/admin/model", {
    method: "PUT",
    body: JSON.stringify({
      provider: "openrouter",
      model: "deepseek/deepseek-chat",
      apiKey: "demo-placeholder",
    }),
  });
  step(3, "model configured", "placeholder; no network call is made");

  const conversation = await call("/api/conversations", {
    method: "POST",
    body: JSON.stringify({ title: "Demo" }),
  });
  await call(`/api/conversations/${conversation.conversation.id}/messages`, {
    method: "POST",
    body: JSON.stringify({ text: "The demo release ships on Friday." }),
  });
  step(4, "conversation created with one message", conversation.conversation.title);

  const memory = await call("/api/memory", {
    method: "POST",
    body: JSON.stringify({
      text: "The demo prefers short answers with the conclusion first.",
      kind: "preference",
      scope: "global",
      tags: ["style", "demo"],
    }),
  });
  step(5, "memory written", `${memory.item.kind} · ${memory.item.scope}`);

  const recalled = await call("/api/memory?q=conclusion");
  step(6, "memory recalled by keyword", `${recalled.items.length} hit(s)`);

  const exported = await call("/api/memory/export");
  const imported = await call("/api/memory/import", {
    method: "POST",
    body: JSON.stringify(exported),
  });
  step(
    7,
    "memory exported and re-imported",
    `${exported.count} exported, ${imported.imported} new, ${imported.skipped} duplicate`,
  );

  const goal = await call("/api/goals", {
    method: "POST",
    body: JSON.stringify({
      title: "Ship the demo",
      objective: "Produce a demo that a stranger can run in one command.",
      criteria: ["One command", "No model key required"],
    }),
  });
  step(8, "goal created", `${goal.goal.criteria.length} criteria, budgeted turns`);

  const skill = await call("/api/skills", {
    method: "POST",
    body: JSON.stringify({
      name: "Release checklist",
      description: "Checklist to run before tagging a release.",
      instructions: "1. Run typecheck\n2. Run tests\n3. Check docs links\n4. Tag",
      tags: ["release"],
    }),
  });
  step(9, "skill created", skill.skill.id);

  const workspaceDir = join(dataDir, "users", registered.user.id, "workspace");
  mkdirSync(join(workspaceDir, "notes"), { recursive: true });
  writeFileSync(join(workspaceDir, "notes", "release.md"), "# Release\n- one command\n");
  const workspace = await call("/api/workspace?path=notes");
  const file = await call("/api/workspace/file?path=notes/release.md");
  step(10, "workspace listed and read", `${workspace.entries.length} entr${workspace.entries.length === 1 ? "y" : "ies"}, ${file.text.split("\n").length} lines`);
  const wsSearch = await call("/api/workspace/search?q=command");
  if (wsSearch.matches?.length !== 1) throw new Error("workspace search returned an unexpected shape");
  step(11, "workspace search found the line", `${wsSearch.matches[0].path}:${wsSearch.matches[0].line}`);

  const policy = await call("/api/policy");
  step(12, "policy engine loaded", `${policy.policy.rules.length} default rules`);

  const channels = await call("/api/channels");
  step(13, "seven channel adapters present", channels.channels.map((item) => item.id).join(", "));

  const events = await call("/api/events/log?limit=5");
  step(14, "event log has entries", `${events.events.length} recent event(s)`);

  const search = await call("/api/search?q=demo");
  if (!Array.isArray(search.hits) || search.scanned < 1) throw new Error("search returned an unexpected shape");
  if (search.hits.length < 1) throw new Error("search did not find the demo message");
  step(
    15,
    "transcript search scanned every conversation",
    `${search.scanned} conversation(s), ${search.hits.length} hit(s) for "demo"`,
  );

  const inbox = await call("/api/inbox");
  if (typeof inbox.count !== "number" || !inbox.brief) throw new Error("inbox returned an unexpected shape");
  step(16, "inbox projects what needs the owner", `${inbox.count} waiting · ${inbox.brief.waiting.approvals} approval(s)`);

  const heartbeat = await call("/api/heartbeat");
  if (typeof heartbeat.enabled !== "boolean") throw new Error("heartbeat status returned an unexpected shape");
  step(17, "heartbeat reports its decision", `${heartbeat.enabled ? "on" : "off"} · ${heartbeat.decision.reason}`);

  console.log("\nDemo complete. The instance was temporary and has been removed.");
} catch (error) {
  console.error("Demo failed:", error.message);
  console.error(log.slice(-2000));
  process.exitCode = 1;
} finally {
  child.kill();
  await new Promise((resolve) => setTimeout(resolve, 600));
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(piDir, { recursive: true, force: true });
}
