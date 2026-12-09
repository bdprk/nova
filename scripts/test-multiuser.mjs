/**
 * End-to-end multi-account test.
 *
 * Boots a real server on a temporary data directory, registers two accounts,
 * and checks that every cross-account read or write answers 404 — not 403,
 * which would confirm that the id exists. It also covers the public auth
 * status endpoint, admin force-close, disable/kick, and the shard layout.
 */
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";

const root = process.cwd();
const dataDir = mkdtempSync(join(tmpdir(), "nova-multiuser-"));
// An empty pi directory keeps the test independent of whatever model the
// machine running it happens to have configured.
const piDir = mkdtempSync(join(tmpdir(), "nova-multiuser-pi-"));
mkdirSync(piDir, { recursive: true });
const port = 4400 + Math.floor(Math.random() * 90);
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

const results = [];
function check(name, actual, expected) {
  const ok = actual === expected;
  results.push({ name, ok, actual, expected });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}  (${actual} vs ${expected})`);
}

function jar() {
  const cookies = new Map();
  return {
    store: cookies,
    header() {
      return [...cookies].map(([k, v]) => `${k}=${v}`).join("; ");
    },
    absorb(response) {
      const raw = response.headers.getSetCookie?.() ?? [];
      for (const line of raw) {
        const [pair] = line.split(";");
        const eq = pair.indexOf("=");
        if (eq <= 0) continue;
        cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
      }
    },
  };
}

async function call(jarRef, path, init = {}) {
  const headers = { ...(init.headers || {}) };
  if (init.body !== undefined) headers["content-type"] = "application/json";
  const cookie = jarRef.header();
  if (cookie) headers.cookie = cookie;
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
  let ready = false;
  for (let i = 0; i < 200; i += 1) {
    try {
      const probe = await fetch(`${base}/api/health`);
      if (probe.ok) {
        ready = true;
        break;
      }
    } catch {
      // server is still booting
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  if (!ready) throw new Error(`server never became ready\n${log}`);

  // ---------------------------------------------------------------- accounts
  const alice = jar();
  const bob = jar();

  const anon = await call(jar(), "/api/bootstrap");
  check("anonymous bootstrap", anon.status, 401);

  const aliceReg = await call(alice, "/api/auth/register", {
    method: "POST",
    body: JSON.stringify({ username: "alice", displayName: "Alice", password: "hunter2hunter2" }),
  });
  check("alice registers", aliceReg.status, 201);
  check("alice is admin", aliceReg.body?.user?.role, "admin");
  const aliceCsrf = aliceReg.body?.csrf;

  const bobReg = await call(bob, "/api/auth/register", {
    method: "POST",
    body: JSON.stringify({ username: "bob", displayName: "Bob", password: "hunter2hunter2" }),
  });
  check("bob registers", bobReg.status, 201);
  check("bob is member", bobReg.body?.user?.role, "member");
  const bobCsrf = bobReg.body?.csrf;

  // ------------------------------------------------------- first-run model setup
  const noModel = await call(alice, "/api/bootstrap");
  check("bootstrap before a model is configured", noModel.status, 503);
  check("bootstrap reports the setup state", noModel.body?.code, "model_not_configured");

  const bobModelRead = await call(bob, "/api/admin/model");
  check("bob cannot read model settings", bobModelRead.status, 403);

  const bobModelWrite = await call(bob, "/api/admin/model", {
    method: "PUT",
    csrf: bobCsrf,
    body: JSON.stringify({ provider: "openai", model: "gpt-4o-mini", apiKey: "sk-or-v1-smoke-test-key" }),
  });
  check("bob cannot write model settings", bobModelWrite.status, 403);

  const bobModelTest = await call(bob, "/api/admin/model/test", {
    method: "POST",
    csrf: bobCsrf,
    body: JSON.stringify({ provider: "openai", model: "gpt-4o-mini", apiKey: "sk-or-v1-smoke-test-key" }),
  });
  check("bob cannot probe a model", bobModelTest.status, 403);

  const modelSave = await call(alice, "/api/admin/model", {
    method: "PUT",
    csrf: aliceCsrf,
    body: JSON.stringify({
      provider: "openrouter",
      model: "deepseek/deepseek-chat",
      apiKey: "sk-or-v1-smoke-test-key",
    }),
  });
  check("alice saves the model", modelSave.status, 200);
  check("model is ready after saving", modelSave.body?.ready, true);
  check("save response never echoes the key", JSON.stringify(modelSave.body ?? {}).includes("sk-or-v1-smoke-test-key"), false);

  // A closed port proves the probe reports a network failure instead of
  // hanging or leaking a stack trace. No real provider is contacted.
  const deadTest = await call(alice, "/api/admin/model/test", {
    method: "POST",
    csrf: aliceCsrf,
    body: JSON.stringify({ provider: "openai", model: "gpt-4o-mini", baseUrl: "http://127.0.0.1:1/v1" }),
  });
  check("probe against a dead endpoint fails", deadTest.status, 502);
  check("probe failure is a clean message", typeof deadTest.body?.detail, "string");
  check("probe failure never echoes the stored key", JSON.stringify(deadTest.body ?? {}).includes("sk-or-v1-smoke-test-key"), false);

  const modelRead = await call(alice, "/api/admin/model");
  check("alice reads model settings", modelRead.status, 200);
  check("read reports a stored key", modelRead.body?.model?.hasApiKey, true);
  check("read never returns the key", JSON.stringify(modelRead.body ?? {}).includes("sk-or-v1-smoke-test-key"), false);

  const afterSetup = await call(alice, "/api/bootstrap");
  check("bootstrap recovers after model setup", afterSetup.status, 200);

  // -------------------------------------------------------- per-account persona
  const alicePersonaSave = await call(alice, "/api/persona", {
    method: "PUT",
    csrf: aliceCsrf,
    body: JSON.stringify({ displayName: "Avery", instructions: "Answer in short bullets." }),
  });
  check("alice saves her persona", alicePersonaSave.status, 200);
  check("alice's persona is applied", alicePersonaSave.body?.persona?.displayName, "Avery");

  const bobPersona = await call(bob, "/api/persona");
  check("bob reads his own persona", bobPersona.status, 200);
  check("bob does not inherit alice's name", bobPersona.body?.persona?.displayName, "there");
  check("bob has no instructions from alice", bobPersona.body?.persona?.instructions ?? null, null);

  const alicePersona = await call(alice, "/api/persona");
  check("alice's persona survives a fresh read", alicePersona.body?.persona?.instructions, "Answer in short bullets.");

  // --------------------------------------------------------------- csrf gate
  const noCsrf = await call(alice, "/api/conversations", {
    method: "POST",
    body: JSON.stringify({ title: "no csrf" }),
  });
  check("post without csrf", noCsrf.status, 403);

  const wrongCsrf = await call(alice, "/api/conversations", {
    method: "POST",
    csrf: bobCsrf,
    body: JSON.stringify({ title: "wrong csrf" }),
  });
  check("post with another session's csrf", wrongCsrf.status, 403);

  // ----------------------------------------------------------- own data works
  const aliceChat = await call(alice, "/api/conversations", {
    method: "POST",
    csrf: aliceCsrf,
    body: JSON.stringify({ title: "alice private" }),
  });
  check("alice creates a conversation", aliceChat.status, 201);
  const aliceChatId = aliceChat.body?.conversation?.id;

  const aliceMemory = await call(alice, "/api/memory", {
    method: "POST",
    csrf: aliceCsrf,
    body: JSON.stringify({ text: "alice prefers short answers" }),
  });
  check("alice creates a memory", aliceMemory.status, 201);
  check("the created memory has plain tags", Array.isArray(aliceMemory.body?.item?.tags), true);
  const aliceMemoryId = aliceMemory.body?.item?.id ?? aliceMemory.body?.memory?.id;

  const aliceRoutine = await call(alice, "/api/routines", {
    method: "POST",
    csrf: aliceCsrf,
    body: JSON.stringify({
      conversationId: aliceChatId,
      title: "weekly review",
      prompt: "summarise the week",
      schedule: { kind: "daily", time: "09:00" },
    }),
  });
  check("alice creates a routine", aliceRoutine.status, 201);
  check("the created routine keeps its schedule", aliceRoutine.body?.routine?.schedule?.time, "09:00");

  const aliceGoal = await call(alice, "/api/goals", {
    method: "POST",
    csrf: aliceCsrf,
    body: JSON.stringify({ title: "ship nova", objective: "ship a usable multi-account agent" }),
  });
  check("alice creates a goal", aliceGoal.status, 201);
  const aliceGoalId = aliceGoal.body?.goal?.id;

  const aliceReminder = await call(alice, "/api/reminders", {
    method: "POST",
    csrf: aliceCsrf,
    body: JSON.stringify({
      conversationId: aliceChatId,
      text: "drink water",
      dueAt: Date.now() + 600_000,
    }),
  });
  check("alice creates a reminder", aliceReminder.status, 201);
  const aliceReminderId = aliceReminder.body?.reminder?.id;

  const ownBootstrap = await call(alice, "/api/bootstrap");
  check("alice bootstrap", ownBootstrap.status, 200);
  const aliceChats = (ownBootstrap.body?.conversations ?? []).map((chat) => chat.id);
  check("alice's shard contains her chat", aliceChats.includes(aliceChatId) ? 1 : 0, 1);

  // A PATCH returns the committed item. The response must be plain JSON, not a
  // durable overlay that settles when the transaction closes.
  if (aliceMemoryId) {
    const edited = await call(alice, `/api/memory/${aliceMemoryId}`, {
      method: "PATCH",
      csrf: aliceCsrf,
      body: JSON.stringify({ text: "alice prefers very short answers", tags: ["style", "tone"] }),
    });
    check("alice edits her memory", edited.status, 200);
    check("the edited memory keeps its tags", (edited.body?.item?.tags ?? []).join(","), "style,tone");
    check("the edited memory is revision 2", edited.body?.item?.revision, 2);
  }

  // --------------------------------------------------- bob cannot see any of it
  const bobBootstrap = await call(bob, "/api/bootstrap");
  check("bob bootstrap", bobBootstrap.status, 200);
  const bobChats = (bobBootstrap.body?.conversations ?? []).map((chat) => chat.id);
  check("bob's shard does not contain alice's chat", bobChats.includes(aliceChatId) ? 1 : 0, 0);
  check("bob's shard has no memory from alice", (bobBootstrap.body?.memory?.items ?? []).length, 0);
  check("bob sees zero memory", (bobBootstrap.body?.memory?.items ?? []).length, 0);

  const crossChat = await call(bob, `/api/conversations/${aliceChatId}/messages`);
  check("bob reads alice's conversation", crossChat.status, 404);

  const bobSearch = await call(bob, "/api/search?q=alice");
  check("bob searches across accounts", bobSearch.status, 200);
  check("bob's search scans only his own shard", bobSearch.body?.scanned, bobChats.length);
  check("bob's search finds nothing of alice's", (bobSearch.body?.hits ?? []).length, 0);

  const crossChatWrite = await call(bob, `/api/conversations/${aliceChatId}`, {
    method: "PATCH",
    csrf: bobCsrf,
    body: JSON.stringify({ title: "hijacked" }),
  });
  check("bob patches alice's conversation", crossChatWrite.status, 404);

  if (aliceMemoryId) {
    const crossMemory = await call(bob, `/api/memory/${aliceMemoryId}`, {
      method: "PATCH",
      csrf: bobCsrf,
      body: JSON.stringify({ text: "overwritten" }),
    });
    check("bob patches alice's memory", crossMemory.status, 404);

    const crossMemoryDelete = await call(bob, `/api/memory/${aliceMemoryId}`, {
      method: "DELETE",
      csrf: bobCsrf,
    });
    check("bob deletes alice's memory", crossMemoryDelete.status, 404);
  }

  if (aliceGoalId) {
    const crossGoal = await call(bob, `/api/goals/${aliceGoalId}`);
    check("bob reads alice's goal", crossGoal.status, 404);
  }

  if (aliceReminderId) {
    const crossReminder = await call(bob, `/api/reminders/${aliceReminderId}/cancel`, {
      method: "POST",
      csrf: bobCsrf,
    });
    check("bob cancels alice's reminder", crossReminder.status, 404);
  }

  const crossSkillDraft = await call(bob, "/api/skill-drafts/does-not-exist/approve", {
    method: "POST",
    csrf: bobCsrf,
  });
  check("bob approves an unknown draft", crossSkillDraft.status, 404);

  const crossMcp = await call(bob, "/api/mcp/does-not-exist/connect", {
    method: "POST",
    csrf: bobCsrf,
  });
  check("bob connects an unknown mcp server", crossMcp.status, 404);

  const crossChannel = await call(bob, "/api/channels/does-not-exist/start", {
    method: "POST",
    csrf: bobCsrf,
  });
  check("bob starts an unknown channel", crossChannel.status, 404);

  // ------------------------------------------------------------- admin surface
  const bobAdmin = await call(bob, "/api/admin/users");
  check("bob cannot list users", bobAdmin.status, 403);

  // The CSRF gate must cover admin and auth routes, not just the shard API: a
  // browser can post these cross-site, and they used to dispatch before it.
  const csrfStrip = await call(alice, "/api/admin/settings", {
    method: "PATCH",
    body: JSON.stringify({ registrationOpen: true }),
  });
  check("a mutating admin call without CSRF is rejected", csrfStrip.status, 403);

  const aliceUsers = await call(alice, "/api/admin/users");
  check("alice lists users", aliceUsers.status, 200);
  check("two accounts listed", aliceUsers.body?.users?.length, 2);

  // ------------------------------------------------------------- disable / kick
  const bobId = bobReg.body?.user?.id;
  const disable = await call(alice, `/api/admin/users/${bobId}`, {
    method: "PATCH",
    csrf: aliceCsrf,
    body: JSON.stringify({ disabled: true }),
  });
  check("alice disables bob", disable.status, 200);

  const bobAfterDisable = await call(bob, "/api/bootstrap");
  check("bob's cookie stops working", bobAfterDisable.status, 401);

  const bobLogin = await call(jar(), "/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ username: "bob", password: "hunter2hunter2" }),
  });
  check("bob cannot log in while disabled", bobLogin.status, 403);

  // --------------------------------------------------------------- registration
  const close = await call(alice, "/api/admin/settings", {
    method: "PATCH",
    csrf: aliceCsrf,
    body: JSON.stringify({ registrationOpen: false }),
  });
  check("alice closes registration", close.status, 200);

  const carol = await call(jar(), "/api/auth/register", {
    method: "POST",
    body: JSON.stringify({ username: "carol", displayName: "Carol", password: "hunter2hunter2" }),
  });
  check("registration is refused when closed", carol.status, 403);

  const anonStatus = await call(jar(), "/api/auth/status");
  check("anonymous status is public", anonStatus.status, 200);
  check("status reports registration closed", anonStatus.body?.registrationOpen, false);
  check("status reports accounts exist", anonStatus.body?.hasAccounts, true);

  // ------------------------------------------------------------- admin host close
  const hosts = await call(alice, "/api/admin/hosts");
  check("alice lists open shards", hosts.status, 200);
  const closed = await call(alice, `/api/admin/hosts/${bobId}`, { method: "DELETE", csrf: aliceCsrf });
  check("alice force-closes bob's shard", closed.status, 200);
  const afterClose = await call(alice, "/api/admin/hosts");
  check("closed shard leaves the open set", afterClose.body?.open?.includes(bobId), false);

  // --------------------------------------------------------------- audit trail
  const audit = await call(alice, "/api/admin/audit?limit=50");
  check("admin reads the audit trail", audit.status, 200);
  check(
    "audit records the shard close",
    (audit.body?.entries ?? []).some((entry) => String(entry.action).includes("host")),
    true,
  );
  const bobAudit = await call(bob, "/api/admin/audit");
  // Bob's session may already be gone by this point, so accept either "not
  // signed in" or "signed in but not an admin"; what matters is never 200.
  check("a member cannot read the audit trail", [401, 403].includes(bobAudit.status), true);

  // ------------------------------------------------------------------- logout
  const logout = await call(alice, "/api/auth/logout", { method: "POST", csrf: aliceCsrf });
  check("alice logs out", logout.status, 200);
  const afterLogout = await call(alice, "/api/bootstrap");
  check("alice's cookie is dead", afterLogout.status, 401);

  // -------------------------------------------------------------- shard layout
  const { existsSync, readdirSync } = await import("node:fs");
  const usersDir = join(dataDir, "users");
  const shards = existsSync(usersDir) ? readdirSync(usersDir) : [];
  check("one shard per account", shards.length, 2);
  check("auth.sqlite exists", existsSync(join(dataDir, "auth.sqlite")) ? 1 : 0, 1);
  const shardHasDb = shards.every((id) => existsSync(join(usersDir, id, "nova.sqlite")));
  check("every shard has its own nova.sqlite", shardHasDb ? 1 : 0, 1);
  check("no shared nova.sqlite at the root", existsSync(join(dataDir, "nova.sqlite")) ? 1 : 0, 0);
} catch (error) {
  console.error("FATAL", error);
  console.error(log.slice(-4000));
  results.push({ name: "harness", ok: false });
} finally {
  child.kill();
  await new Promise((resolve) => setTimeout(resolve, 800));
  rmSync(dataDir, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length > 0) {
  console.error("failed:", failed.map((r) => r.name).join(", "));
  process.exitCode = 1;
}
