/**
 * End-to-end: a group host delegates, and sessions do not bleed across groups.
 *
 * Two groups share the same pair of bots. The default speaker in each is the
 * host; the stub makes it call ask_bot. The receiver must answer in its own
 * session, the handoff card must land in that group's transcript, and the two
 * groups must get *different* receiver sessions — the bot × group split that
 * keeps one group's context out of another.
 *
 * Run:  node --import tsx scripts/test-handoff-group.mjs
 */
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";

const root = process.cwd();
const dataDir = mkdtempSync(join(tmpdir(), "nova-hog-"));
const piDir = mkdtempSync(join(tmpdir(), "nova-hog-pi-"));
const port = 5100 + Math.floor(Math.random() * 90);
const base = `http://127.0.0.1:${port}`;
const seen = [];
const RECEIVER_TEXT = "the desk research is done";

function frame(payload) {
  return `data: ${JSON.stringify(payload)}\n\n`;
}
function completion(content) {
  const b = { id: "c", object: "chat.completion.chunk", created: 0, model: "test-model" };
  return `${frame({ ...b, choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }] })}${
    frame({ ...b, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })
  }${frame({ ...b, choices: [], usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 } })}data: [DONE]\n\n`;
}

const provider = createServer((req, res) => {
  let raw = "";
  req.on("data", (chunk) => (raw += chunk));
  req.on("end", () => {
    seen.push({ body: raw });
    const messages = JSON.parse(raw).messages ?? [];
    const text = JSON.stringify(messages);
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (text.includes("You were asked by")) {
      res.end(completion(RECEIVER_TEXT));
      return;
    }
    if (text.includes("ask_bot → Atlas")) {
      res.end(completion("the host reports the task is done"));
      return;
    }
    const b = { id: "c", object: "chat.completion.chunk", created: 0, model: "test-model" };
    res.write(
      frame({
        ...b,
        choices: [
          {
            index: 0,
            delta: {
              role: "assistant",
              content: "",
              tool_calls: [{ index: 0, id: "call_ask", type: "function", function: { name: "ask_bot", arguments: "" } }],
            },
          },
        ],
      }),
    );
    res.write(
      frame({
        ...b,
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                { index: 0, function: { arguments: JSON.stringify({ bot: "Atlas", instruction: "research the desk" }) } },
              ],
            },
          },
        ],
      }),
    );
    res.write(frame({ ...b, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }));
    res.write(frame({ ...b, choices: [], usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 } }));
    res.end("data: [DONE]\n\n");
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
    NOVA_API_KEY: "{{SECRET_hog4m1z}}",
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
  return { status: response.status, body: await response.json().catch(() => null) };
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
    body: JSON.stringify({ username: "owner", password: "{{SECRET_hog8k3q}}" }),
  });
  const csrf = registered.body?.csrf;
  await call(owner, "/api/admin/model", {
    method: "PUT",
    csrf,
    body: JSON.stringify({ provider: "openai", model: "test-model", baseUrl: `http://127.0.0.1:${providerPort}/v1`, apiKey: "test-key" }),
  });
  const sable = await call(owner, "/api/bots", {
    method: "POST",
    csrf,
    body: JSON.stringify({ name: "Sable", identity: "editor", color: "#7c3aed", delegate: true }),
  });
  const atlas = await call(owner, "/api/bots", {
    method: "POST",
    csrf,
    body: JSON.stringify({ name: "Atlas", identity: "researcher", color: "#0f766e" }),
  });
  const sableId = sable.body?.bot?.id;
  const atlasId = atlas.body?.bot?.id;

  const desk = await call(owner, "/api/groups", {
    method: "POST",
    csrf,
    body: JSON.stringify({ name: "Desk", botIds: [sableId, atlasId], defaultBotId: sableId }),
  });
  const lab = await call(owner, "/api/groups", {
    method: "POST",
    csrf,
    body: JSON.stringify({ name: "Lab", botIds: [sableId, atlasId], defaultBotId: sableId }),
  });
  check("two groups are created", [desk.status, lab.status].join(","), "201,201");

  const chatDesk = await call(owner, "/api/conversations", {
    method: "POST",
    csrf,
    body: JSON.stringify({ title: "Desk" }),
  });
  const deskChatId = chatDesk.body?.conversation?.id;
  await call(owner, `/api/conversations/${deskChatId}/group`, {
    method: "PUT",
    csrf,
    body: JSON.stringify({ groupId: desk.body?.group?.id }),
  });

  const chatLab = await call(owner, "/api/conversations", {
    method: "POST",
    csrf,
    body: JSON.stringify({ title: "Lab" }),
  });
  const labChatId = chatLab.body?.conversation?.id;
  await call(owner, `/api/conversations/${labChatId}/group`, {
    method: "PUT",
    csrf,
    body: JSON.stringify({ groupId: lab.body?.group?.id }),
  });

  const deskAsk = await call(owner, `/api/conversations/${deskChatId}/ask`, {
    method: "POST",
    csrf,
    body: JSON.stringify({ text: "get the desk research done", timeoutMs: 60_000 }),
  });
  check("the desk host answers", deskAsk.body?.answer, "the host reports the task is done");

  const labAsk = await call(owner, `/api/conversations/${labChatId}/ask`, {
    method: "POST",
    csrf,
    body: JSON.stringify({ text: "get the lab research done", timeoutMs: 60_000 }),
  });
  check("the lab host answers", labAsk.body?.answer, "the host reports the task is done");

  const handoffs = await call(owner, "/api/handoffs");
  const rows = (handoffs.body?.items ?? []).filter((row) => row.toBotId === atlasId);
  check("each group produced one handoff", rows.length, 2);
  const desks = rows.find((row) => row.fromConversationId === String(deskChatId));
  const labs = rows.find((row) => row.fromConversationId === String(labChatId));
  check("the desk handoff came from the desk chat", Boolean(desks), true);
  check("the lab handoff came from the lab chat", Boolean(labs), true);
  check("the two groups use different receiver sessions", desks?.toConversationId !== labs?.toConversationId, true);
  check("both handoffs are done", [desks?.status, labs?.status].join(","), "done,done");

  const messages = await call(owner, `/api/conversations/${deskChatId}/messages?limit=80`);
  const entries = messages.body?.entries ?? [];
  check(
    "the desk transcript carries the handoff card",
    entries.some((entry) => entry.kind === "app.handoff" && entry.data?.to === "Atlas"),
    true,
  );
  check(
    "the desk transcript records the host as speaker",
    entries.some((entry) => entry.kind === "app.speaker" && entry.data?.name === "Sable"),
    true,
  );
} catch (error) {
  console.error("GROUP HANDOFF TEST CRASHED", error);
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