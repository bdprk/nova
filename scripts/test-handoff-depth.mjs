/**
 * End-to-end: a handoff chain stops at depth 2.
 *
 * Sable asks Atlas (depth 1); Atlas is itself a receiver and may ask Nona
 * (depth 2); Nona tries Kiro, which must be refused at depth 3. The kiro row
 * must not exist, and the depth on the audit rows must be derived from the
 * running chain rather than trusted from the model.
 *
 * Run:  node --import tsx scripts/test-handoff-depth.mjs
 */
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";

const root = process.cwd();
const dataDir = mkdtempSync(join(tmpdir(), "nova-hod-"));
const piDir = mkdtempSync(join(tmpdir(), "nova-hod-pi-"));
const port = 5600 + Math.floor(Math.random() * 90);
const base = `http://127.0.0.1:${port}`;
const seen = [];

function frame(payload) {
  return `data: ${JSON.stringify(payload)}\n\n`;
}
function completion(content) {
  const b = { id: "c", object: "chat.completion.chunk", created: 0, model: "test-model" };
  return `${frame({ ...b, choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }] })}${frame({ ...b, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}data: [DONE]\n\n`;
}
function toolCall(name, args) {
  const b = { id: "c", object: "chat.completion.chunk", created: 0, model: "test-model" };
  return (
    frame({ ...b, choices: [{ index: 0, delta: { role: "assistant", content: "", tool_calls: [{ index: 0, id: `call_${name}`, type: "function", function: { name, arguments: "" } }] } }] }) +
    frame({ ...b, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: JSON.stringify(args) } }] } }] }) +
    frame({ ...b, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })
  );
}

const provider = createServer((req, res) => {
  let raw = "";
  req.on("data", (chunk) => (raw += chunk));
  req.on("end", () => {
    seen.push(raw);
    const messages = JSON.parse(raw).messages ?? [];
    const text = JSON.stringify(messages);
    const isReceiver = text.includes("You were asked by");
    const isSummary = text.includes("context summarization assistant");
    const hasToolResult = messages.some((message) => message.role === "tool");
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (isSummary) {
      res.end(completion("## Goal\nContinue the handoff chain.\n\n## Constraints & Preferences\n- (none)\n\n## Progress\n### Done\n- [x] Started.\n\n### In Progress\n- [ ] Continue.\n\n### Blocked\n- (none)\n\n## Key Decisions\n- **Chain**: keep depth bounded.\n\n## Next Steps\n1. Continue the chain.\n\n## Critical Context\n- (none)"));
      return;
    }
    if (!isReceiver) {
      if (text.includes("ask_bot → Atlas")) res.end(completion("done"));
      else res.end(toolCall("ask_bot", { bot: "Atlas", instruction: "chain two", tools: ["ask_bot"] }));
      return;
    }
    // A receiver turn.
    if (!hasToolResult) {
      if (text.includes("chain two")) {
        res.end(toolCall("ask_bot", { bot: "Nona", instruction: "chain three", tools: ["ask_bot"] }));
        return;
      }
      if (text.includes("chain three")) {
        res.end(toolCall("ask_bot", { bot: "Kiro", instruction: "chain four", tools: ["ask_bot"] }));
        return;
      }
      res.end(completion("something else"));
      return;
    }
    if (text.includes("chain three")) res.end(completion("nona blocked"));
    else res.end(completion("atlas done"));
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
    HOME: dataDir,
    USERPROFILE: dataDir,
    NOVA_RUNTIME_SETTINGS_PATH: `${dataDir}/runtime.json`,
    NOVA_CHANNELS_AUTOSTART: "false",
    NOVA_ALLOW_PRIVATE_FETCH: "true",
    NOVA_SANDBOX: "none",
    NOVA_MEMORY_VECTORS: "off",
    NOVA_PROVIDER: "openai",
    NOVA_MODEL: "test-model",
    NOVA_BASE_URL: `http://127.0.0.1:${providerPort}/v1`,
    NOVA_API_KEY: "{{SECRET_depth1}}",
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
    body: JSON.stringify({ username: "owner", password: "{{SECRET_depth2}}" }),
  });
  const csrf = registered.body?.csrf;
  await call(owner, "/api/admin/model", {
    method: "PUT",
    csrf,
    body: JSON.stringify({ provider: "openai", model: "test-model", baseUrl: `http://127.0.0.1:${providerPort}/v1`, apiKey: "test-key" }),
  });
  const makeBot = async (name) =>
    (await call(owner, "/api/bots", {
      method: "POST",
      csrf,
      body: JSON.stringify({ name, identity: name, delegate: true }),
    })).body?.bot;
  const sable = await makeBot("Sable");
  const atlas = await makeBot("Atlas");
  const nona = await makeBot("Nona");
  const kiro = await makeBot("Kiro");
  const chat = await call(owner, "/api/conversations", { method: "POST", csrf, body: JSON.stringify({ title: "Depth" }) });
  const conversationId = chat.body?.conversation?.id;
  await call(owner, `/api/conversations/${conversationId}/bot`, {
    method: "PUT",
    csrf,
    body: JSON.stringify({ botId: sable.id }),
  });

  const asked = await call(owner, `/api/conversations/${conversationId}/ask`, {
    method: "POST",
    csrf,
    body: JSON.stringify({ text: "ask the chain", timeoutMs: 90_000 }),
  });
  check("the outermost turn answers", asked.status, 200);

  const handoffs = await call(owner, "/api/handoffs");
  const rows = (handoffs.body?.items ?? []).filter((row) => [atlas.id, nona.id, kiro.id].includes(row.toBotId));
  const toAtlas = rows.find((row) => row.toBotId === atlas.id);
  const toNona = rows.find((row) => row.toBotId === nona.id);
  check("depth one exists", toAtlas?.depth, 1);
  check("depth two exists", toNona?.depth, 2);
  check("depth two came from depth one's session", toNona?.fromConversationId, toAtlas?.toConversationId);
  check("no depth-three row exists", rows.some((row) => row.toBotId === kiro.id), false);
  check("both depth rows finished", [toAtlas?.status, toNona?.status].join(","), "done,done");

  const nonaTurn = seen.find((body) => body.includes("Instruction: chain three"));
  const nonaSecond = seen.filter((body) => body.includes("Instruction: chain three")).at(-1) ?? "";
  check("the depth-three refusal reached the receiver", /at most 2 deep/.test(nonaSecond), true);
  check("the receiver kept its own turn", Boolean(nonaTurn), true);
} catch (error) {
  console.error("DEPTH TEST CRASHED", error);
  console.error(log.slice(-3000));
  results.push({ name: "test run", ok: false });
} finally {
  child.kill();
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, 2_000);
    child.on("exit", () => {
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