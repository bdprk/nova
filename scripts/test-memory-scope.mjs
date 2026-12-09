/**
 * End-to-end memory-scope test.
 *
 * The unit tests prove the visibility rule in isolation. This proves the rule
 * survives the real path: a bot-scoped memory written through HTTP is stamped
 * with the bot the conversation is bound to, the drawer still lists every scope
 * for its owner, and a scoped read for another bot or another group does not see
 * it.
 *
 * No model is called: every step here is memory, bots and groups over HTTP.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";

const root = process.cwd();
const dataDir = mkdtempSync(join(tmpdir(), "nova-mem-scope-"));
const piDir = mkdtempSync(join(tmpdir(), "nova-mem-scope-pi-"));
const port = 4900 + Math.floor(Math.random() * 80);
const base = `http://127.0.0.1:${port}`;
const password = "{{SECRET_scopepw71}}";

const results = [];
function check(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}  (${JSON.stringify(actual)} vs ${JSON.stringify(expected)})`);
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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
    NOVA_MODEL: "stub-model",
    NOVA_BASE_URL: "http://127.0.0.1:9/v1",
    NOVA_API_KEY: "{{SECRET_stubmemkey}}",
    PI_AGENT_DIR: piDir,
  },
  stdio: ["ignore", "pipe", "pipe"],
});
let log = "";
child.stdout.on("data", (chunk) => (log += chunk));
child.stderr.on("data", (chunk) => (log += chunk));

const cookies = new Map();
function cookieHeader() {
  return [...cookies].map(([key, value]) => `${key}=${value}`).join("; ");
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

try {
  let healthy = false;
  for (let attempt = 0; attempt < 240; attempt += 1) {
    try {
      healthy = (await fetch(`${base}/api/health`)).ok;
      if (healthy) break;
    } catch {}
    await sleep(250);
  }
  if (!healthy) throw new Error(`server did not boot\n${log}`);

  const reg = await call("/api/auth/register", {
    method: "POST",
    body: JSON.stringify({ username: "admin", password }),
  });
  if (reg.status !== 201) throw new Error(`register failed: ${JSON.stringify(reg.body)}`);
  const csrf = reg.body.csrf;

  // Two bots, so a per-bot memory has a real owner to attach to.
  const sable = await call("/api/bots", { method: "POST", body: JSON.stringify({ name: "Sable" }) }, csrf);
  const atlas = await call("/api/bots", { method: "POST", body: JSON.stringify({ name: "Atlas" }) }, csrf);
  check("two bots are created", [sable.status, atlas.status], [201, 201]);
  const sableId = sable.body.bot.id;
  const atlasId = atlas.body.bot.id;

  // One conversation per bot, each bound so the binding can supply the owner.
  const sableChat = await call("/api/conversations", { method: "POST", body: JSON.stringify({ title: "Sable chat" }) }, csrf);
  const atlasChat = await call("/api/conversations", { method: "POST", body: JSON.stringify({ title: "Atlas chat" }) }, csrf);
  const sableChatId = sableChat.body.conversation.id;
  const atlasChatId = atlasChat.body.conversation.id;
  await call(`/api/conversations/${encodeURIComponent(sableChatId)}/bot`, { method: "PUT", body: JSON.stringify({ botId: sableId }) }, csrf);
  await call(`/api/conversations/${encodeURIComponent(atlasChatId)}/bot`, { method: "PUT", body: JSON.stringify({ botId: atlasId }) }, csrf);

  // A bot-scoped memory written without a bot id: the server must resolve the
  // owner from the conversation binding rather than store an orphan.
  const sableMemory = await call(
    "/api/memory",
    {
      method: "POST",
      body: JSON.stringify({
        text: "Sable only: the deploy runbook lives in ops/runbook.md",
        scope: "bot",
        conversationId: sableChatId,
      }),
    },
    csrf,
  );
  check("a bot-scoped memory is created", sableMemory.status, 201);
  check("the memory is stamped with the bound bot", sableMemory.body.item.botId, sableId);
  check("the memory has bot scope, not account", sableMemory.body.item.scope, "bot");

  // The account-level memory every assistant may read.
  const shared = await call(
    "/api/memory",
    { method: "POST", body: JSON.stringify({ text: "The user prefers concise Chinese answers.", scope: "account" }) },
    csrf,
  );
  check("an account memory is created", shared.status, 201);
  check("an account memory carries no bot owner", shared.body.item.botId ?? null, null);

  // A group-owned memory.
  const group = await call(
    "/api/groups",
    { method: "POST", body: JSON.stringify({ name: "Desk", botIds: [sableId, atlasId] }) },
    csrf,
  );
  check("a group is created", group.status, 201);
  const groupId = group.body.group.id;
  const deskChat = await call("/api/conversations", { method: "POST", body: JSON.stringify({ title: "Desk chat" }) }, csrf);
  const deskChatId = deskChat.body.conversation.id;
  await call(`/api/conversations/${encodeURIComponent(deskChatId)}/group`, { method: "PUT", body: JSON.stringify({ groupId }) }, csrf);
  const groupMemory = await call(
    "/api/memory",
    {
      method: "POST",
      body: JSON.stringify({ text: "Desk team: releases go out on Fridays.", scope: "group", conversationId: deskChatId }),
    },
    csrf,
  );
  check("a group-scoped memory is created", groupMemory.status, 201);
  check("the memory is stamped with the bound group", groupMemory.body.item.groupId, groupId);

  // The drawer: the owner sees every scope, including the narrower ones.
  const drawer = await call("/api/memory", {}, csrf);
  const drawerScopes = new Set((drawer.body.items ?? []).map((item) => item.scope));
  check("the drawer lists the bot memory", drawerScopes.has("bot"), true);
  check("the drawer lists the group memory", drawerScopes.has("group"), true);
  check("the drawer lists the account memory", drawerScopes.has("account"), true);

  // "About me" groups account memory by person / preference / project and
  // excludes pending proposals and narrower scopes.
  const about = await call("/api/memory/about", {}, csrf);
  // The written memory has no explicit kind, so it lands under "other"; what
  // matters is that it is grouped and visible, not which bucket.
  const aboutAll = [...(about.body.person ?? []), ...(about.body.preference ?? []), ...(about.body.project ?? []), ...(about.body.other ?? [])];
  check("about me includes account memory", aboutAll.some((item) => item.text.includes("concise Chinese")), true);
  check("about me excludes bot-scoped memory", (about.body.other ?? []).some((item) => item.text.startsWith("Sable only")), false);

  // A scoped read as Sable sees its own memory and the account one.
  const asSable = await call(
    `/api/memory?scoped=true&botId=${encodeURIComponent(sableId)}&conversationId=${encodeURIComponent(sableChatId)}`,
    {},
    csrf,
  );
  const sableTexts = (asSable.body.items ?? []).map((item) => item.text);
  check("Sable sees its own bot memory", sableTexts.some((text) => text.startsWith("Sable only")), true);
  check("Sable sees the account memory", sableTexts.some((text) => text.includes("concise Chinese")), true);
  check("Sable does not see the group memory outside the group chat", sableTexts.some((text) => text.includes("releases go out")), false);

  // A scoped read as Atlas must not see Sable's private memory.
  const asAtlas = await call(
    `/api/memory?scoped=true&botId=${encodeURIComponent(atlasId)}&conversationId=${encodeURIComponent(atlasChatId)}`,
    {},
    csrf,
  );
  const atlasTexts = (asAtlas.body.items ?? []).map((item) => item.text);
  check("Atlas does not see Sable's private memory", atlasTexts.some((text) => text.startsWith("Sable only")), false);
  check("Atlas still sees the account memory", atlasTexts.some((text) => text.includes("concise Chinese")), true);

  // Inside the group chat, the group's own memory is visible and Sable's private
  // bot memory is not: the group grants membership, not access to a bot's facts.
  const inGroup = await call(
    `/api/memory?scoped=true&groupId=${encodeURIComponent(groupId)}&conversationId=${encodeURIComponent(deskChatId)}`,
    {},
    csrf,
  );
  const groupTexts = (inGroup.body.items ?? []).map((item) => item.text);
  check("the group chat sees its own memory", groupTexts.some((text) => text.includes("releases go out")), true);
  check("the group chat does not see a member's private memory", groupTexts.some((text) => text.startsWith("Sable only")), false);

  // A scope that has no owner widens to account instead of becoming invisible.
  // The chat must be genuinely unbound: a group binding also sets a default
  // speaker, so writing into the Desk chat does have a bot to attach to.
  const bareChat = await call("/api/conversations", { method: "POST", body: JSON.stringify({ title: "No bot" }) }, csrf);
  const bareChatId = bareChat.body.conversation.id;
  const orphanWrite = await call(
    "/api/memory",
    {
      method: "POST",
      body: JSON.stringify({ text: "Written in a chat with no bot bound.", scope: "bot", conversationId: bareChatId }),
    },
    csrf,
  );
  check("a bot-scope write with no bot widens to account", orphanWrite.body.item.scope, "account");
  const orphanVisible = await call(
    `/api/memory?scoped=true&botId=${encodeURIComponent(atlasId)}&conversationId=${encodeURIComponent(atlasChatId)}`,
    {},
    csrf,
  );
  check(
    "the widened memory is visible to another bot",
    (orphanVisible.body.items ?? []).some((item) => item.text.includes("no bot bound")),
    true,
  );

  // Deleting a bot must not leave its private memory readable by everyone.
  await call(`/api/bots/${encodeURIComponent(sableId)}`, { method: "DELETE" }, csrf);
  const afterDelete = await call(
    `/api/memory?scoped=true&botId=${encodeURIComponent(atlasId)}&conversationId=${encodeURIComponent(atlasChatId)}`,
    {},
    csrf,
  );
  check(
    "a deleted bot's private memory stays invisible",
    (afterDelete.body.items ?? []).some((item) => item.text.startsWith("Sable only")),
    false,
  );
} catch (error) {
  console.error("FATAL", error);
  console.error(log.slice(-2500));
  process.exitCode = 1;
} finally {
  child.kill();
  await sleep(600);
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(piDir, { recursive: true, force: true });
  const failed = results.filter((entry) => !entry.ok).length;
  if (failed > 0 && process.exitCode === undefined) process.exitCode = 1;
  console.log(`\n${results.length - failed}/${results.length} checks passed`);
}