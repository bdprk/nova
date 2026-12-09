/**
 * End-to-end group-chat test.
 *
 * Boots a real server against a scripted OpenAI-compatible provider, creates
 * two bots and a group, then asks the group a question with `@name`. The fake
 * provider records the messages it receives, which is the only way to prove
 * the mention selected the right speaker and was actually stripped from the
 * prompt rather than merely hidden in the UI.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";

const root = process.cwd();
const dataDir = mkdtempSync(join(tmpdir(), "nova-groups-"));
const piDir = mkdtempSync(join(tmpdir(), "nova-groups-pi-"));
const port = 4600 + Math.floor(Math.random() * 90);
const base = `http://127.0.0.1:${port}`;

const seen = [];

function sseCompletion(content) {
  const base = { id: "chatcmpl-test", object: "chat.completion.chunk", created: 0, model: "test-model" };
  const chunks = [
    { ...base, choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }] },
    { ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
    { ...base, choices: [], usage: { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 } },
  ];
  return `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`;
}

const provider = createServer((req, res) => {
  let raw = "";
  req.on("data", (chunk) => (raw += chunk));
  req.on("end", () => {
    seen.push({ url: req.url, body: raw });
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(sseCompletion("ack"));
  });
});
await new Promise((resolve) => provider.listen(0, "127.0.0.1", resolve));
const providerPort = provider.address().port;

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
    NOVA_BASE_URL: `http://127.0.0.1:${providerPort}/v1`,
    NOVA_API_KEY: "test-key",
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

/** Flatten the serialized request so prompt assertions stay provider-agnostic. */
function promptText(request) {
  return String(request?.body ?? "");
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
    body: JSON.stringify({ username: "owner", password: "{{SECRET_grp7a2kd}}" }),
  });
  check("owner registers", registered.status, 201);
  const csrf = registered.body?.csrf;

  await call(owner, "/api/admin/model", {
    method: "PUT",
    csrf,
    body: JSON.stringify({ provider: "openai", model: "test-model" }),
  });

  const sable = await call(owner, "/api/bots", {
    method: "POST",
    csrf,
    body: JSON.stringify({
      name: "Sable",
      identity: "You are Sable, the editor.",
      color: "#7c3aed",
      delegate: true,
    }),
  });
  const atlas = await call(owner, "/api/bots", {
    method: "POST",
    csrf,
    body: JSON.stringify({
      name: "Atlas",
      identity: "You are Atlas, the operator.",
      color: "#0f766e",
    }),
  });
  check("two bots are created", [sable.status, atlas.status].join(","), "201,201");
  const sableId = sable.body?.bot?.id;
  const atlasId = atlas.body?.bot?.id;

  const group = await call(owner, "/api/groups", {
    method: "POST",
    csrf,
    body: JSON.stringify({ name: "Desk", botIds: [sableId, atlasId], defaultBotId: sableId }),
  });
  check("the group is created", group.status, 201);
  const groupId = group.body?.group?.id;

  const chat = await call(owner, "/api/conversations", {
    method: "POST",
    csrf,
    body: JSON.stringify({ title: "Desk" }),
  });
  const conversationId = chat.body?.conversation?.id;
  const bound = await call(owner, `/api/conversations/${conversationId}/group`, {
    method: "PUT",
    csrf,
    body: JSON.stringify({ groupId }),
  });
  check("the chat is bound to the group", bound.status, 200);
  check("the default speaker is the group default", bound.body?.bot?.name, "Sable");
  const groupDir = await call(owner, `/api/workspace?path=groups/${groupId}`);
  check("the group workspace folder exists", groupDir.status, 200);

  const noMention = await call(owner, `/api/conversations/${conversationId}/ask`, {
    method: "POST",
    csrf,
    body: JSON.stringify({ text: "  plain question", timeoutMs: 30_000 }),
  });
  check("the default speaker answers", noMention.status, 200);
  const hostPrompt = promptText(seen.at(-1));
check("the default speaker is still Sable", hostPrompt.includes("Sable"), true);
check("the default speaker is the host", hostPrompt.includes("You are the host of this group"), true);
check("the host is told to use ask_bot", hostPrompt.includes("ask_bot"), true);
check("the host sees the group workspace", hostPrompt.includes(`workspace/groups/${groupId}/`), true);

  const mentioned = await call(owner, `/api/conversations/${conversationId}/ask`, {
    method: "POST",
    csrf,
    body: JSON.stringify({ text: "@Atlas ship the checklist", timeoutMs: 30_000 }),
  });
  check("the mentioned speaker answers", mentioned.status, 200);
  const lastPrompt = promptText(seen.at(-1));
  check("the mention selected Atlas", /speaking as Atlas/.test(lastPrompt), true);
  check("the group roster is in the prompt", lastPrompt.includes("Members:"), true);
  check("the mention text reached the model", lastPrompt.includes("ship the checklist"), true);
  check("the mention prefix was stripped", /@Atlas/.test(lastPrompt), false);

  const summary = await call(owner, `/api/conversations/${conversationId}/messages?limit=80`);
  const textOf = (content) =>
    typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content.map((part) => part?.text ?? "").join("")
        : "";
  const userTexts = (summary.body?.entries ?? [])
    .filter((entry) => entry.kind === "pi.user")
    .map((entry) => textOf(entry.model?.[0]?.content));
  check("the transcript stores the stripped text", userTexts.some((text) => text === "ship the checklist"), true);
  check("the transcript keeps the routing fact", summary.body?.conversation?.group?.name, "Desk");
  const speakerNames = (summary.body?.entries ?? [])
    .filter((entry) => entry.kind === "app.speaker")
    .map((entry) => entry.data?.name);
  check("the transcript records who held the floor", speakerNames.includes("Atlas") && speakerNames.includes("Sable"), true);

  const switched = await call(owner, `/api/conversations/${conversationId}/messages?limit=1`);
  check("the active speaker persisted", switched.body?.conversation?.bot?.name, "Atlas");

  // Without a mention the floor returns to the host: the person should not have
  // to name the coordinator after every delegated task.
  const backToHost = await call(owner, `/api/conversations/${conversationId}/ask`, {
    method: "POST",
    csrf,
    body: JSON.stringify({ text: "summarise what the group found", timeoutMs: 30_000 }),
  });
  check("an unmentioned group turn answers", backToHost.status, 200);
  check("an unmentioned turn returns to the host", /speaking as Sable/.test(promptText(seen.at(-1))), true);
  const hosted = await call(owner, `/api/conversations/${conversationId}/messages?limit=1`);
  check("the topbar speaker returns to the host", hosted.body?.conversation?.bot?.name, "Sable");

  // Deleting a member must repair the roster rather than leave a dangling id.
  const removed = await call(owner, `/api/bots/${encodeURIComponent(atlasId)}`, {
    method: "DELETE",
    csrf,
  });
  check("a group member can be deleted", removed.status, 200);
  const afterDelete = await call(owner, `/api/groups`);
  const desk = (afterDelete.body?.groups ?? []).find((entry) => entry.id === groupId);
  check("the deleted bot leaves the roster", desk?.botIds?.length, 1);
  check("the default speaker is repaired", desk?.defaultBotId, sableId);
  const rebound = await call(owner, `/api/conversations/${conversationId}/messages?limit=1`);
  check("the chat still resolves its group", rebound.body?.conversation?.group?.memberCount, 1);

  const outsider = jar();
  await call(outsider, "/api/auth/register", {
    method: "POST",
    body: JSON.stringify({ username: "outsider", password: "{{SECRET_grp7a2kd}}" }),
  });
  const stolen = await call(outsider, `/api/conversations/${conversationId}/group`, {
    method: "PUT",
    csrf: (await call(outsider, "/api/auth/me")).body?.csrf,
    body: JSON.stringify({ groupId }),
  });
  check("another account cannot bind to this group", stolen.status, 404);

  // A group whose last member is deleted is removed, and any chat bound to it
  // stops claiming to be a group instead of pointing at a ghost.
  const orphan = await call(owner, "/api/groups", {
    method: "POST",
    csrf,
    body: JSON.stringify({ name: "Solo", botIds: [sableId] }),
  });
  const orphanId = orphan.body?.group?.id;
  const orphanChat = await call(owner, "/api/conversations", {
    method: "POST",
    csrf,
    body: JSON.stringify({ title: "Solo" }),
  });
  const orphanConversation = orphanChat.body?.conversation?.id;
  await call(owner, `/api/conversations/${orphanConversation}/group`, {
    method: "PUT",
    csrf,
    body: JSON.stringify({ groupId: orphanId }),
  });
  await call(owner, `/api/bots/${encodeURIComponent(sableId)}`, { method: "DELETE", csrf });
  const groupsAfter = await call(owner, "/api/groups");
  check("an emptied group is removed", (groupsAfter.body?.groups ?? []).some((entry) => entry.id === orphanId), false);
  const orphanAfter = await call(owner, `/api/conversations/${orphanConversation}/messages?limit=1`);
  check("the chat is no longer a group", Boolean(orphanAfter.body?.conversation?.group), false);
} catch (error) {
  console.error("Group test failed:", error.message);
  console.error(log.slice(-2000));
  process.exitCode = 1;
} finally {
  child.kill();
  provider.close();
  await new Promise((resolve) => setTimeout(resolve, 600));
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(piDir, { recursive: true, force: true });
  const failed = results.filter((result) => !result.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  if (failed.length > 0) {
    console.log(`failed: ${failed.map((result) => result.name).join(", ")}`);
    process.exitCode = 1;
  }
}
