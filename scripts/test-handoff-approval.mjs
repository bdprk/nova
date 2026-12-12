/**
 * End-to-end: a delegated turn that needs approval does not deadlock.
 *
 * The receiver runs in its own session. When its write_file parks on the
 * approval gate, the row must surface to the person (account-wide approvals,
 * tagged with the bot that asked). Approving it there must release the receiver
 * and let the caller's ask_bot return. This is the failure mode that makes
 * delegation unusable if it is not handled.
 *
 * Run:  node --import tsx scripts/test-handoff-approval.mjs
 */
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";

const root = process.cwd();
const dataDir = mkdtempSync(join(tmpdir(), "nova-hoa-"));
const piDir = mkdtempSync(join(tmpdir(), "nova-hoa-pi-"));
const port = 5000 + Math.floor(Math.random() * 90);
const base = `http://127.0.0.1:${port}`;

const seen = [];
const RECEIVER_ANSWER = "the notes file was updated";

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
    seen.push({ url: req.url, body: raw });
    const request = JSON.parse(raw);
    const messages = request.messages ?? [];
    const text = JSON.stringify(messages);
    const isReceiver = text.includes("You were asked by");
    const hasToolResult = messages.some((message) => message.role === "tool");
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (isReceiver) {
      if (!hasToolResult) {
        const b = { id: "c", object: "chat.completion.chunk", created: 0, model: "test-model" };
        const call = {
          index: 0,
          id: "call_write",
          type: "function",
          function: { name: "write_file", arguments: "" },
        };
        res.write(frame({ ...b, choices: [{ index: 0, delta: { role: "assistant", content: "", tool_calls: [call] } }] }));
        res.write(
          frame({
            ...b,
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    { index: 0, function: { arguments: JSON.stringify({ path: "notes/handoff.txt", content: "updated by atlas\n" }) } },
                  ],
                },
              },
            ],
          }),
        );
        res.write(frame({ ...b, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }));
        res.write(frame({ ...b, choices: [], usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 } }));
        res.end("data: [DONE]\n\n");
        return;
      }
      res.end(completion(RECEIVER_ANSWER));
      return;
    }
    if (seen.length === 1) {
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
                  {
                    index: 0,
                    function: {
                      arguments: JSON.stringify({ bot: "Atlas", instruction: "update notes/handoff.txt", expected: "confirmation", tools: ["write_file"] }),
                    },
                  },
                ],
              },
            },
          ],
        }),
      );
      res.write(frame({ ...b, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }));
      res.write(frame({ ...b, choices: [], usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 } }));
      res.end("data: [DONE]\n\n");
      return;
    }
    res.end(completion("done"));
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
    NOVA_API_KEY: "{{SECRET_hoa7k2p}}",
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
  const body = await response.json().catch(() => null);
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
    body: JSON.stringify({ username: "owner", password: "{{SECRET_hoa3f9c}}" }),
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
    body: JSON.stringify({ name: "Sable", identity: "editor", color: "#7c3aed", delegate: true, delegateTools: ["write_file"] }),
  });
  const atlas = await call(owner, "/api/bots", {
    method: "POST",
    csrf,
    body: JSON.stringify({ name: "Atlas", identity: "operator", color: "#0f766e" }),
  });
  const atlasId = atlas.body?.bot?.id;
  const chat = await call(owner, "/api/conversations", {
    method: "POST",
    csrf,
    body: JSON.stringify({ title: "Approval desk" }),
  });
  const conversationId = chat.body?.conversation?.id;
  await call(owner, `/api/conversations/${conversationId}/bot`, {
    method: "PUT",
    csrf,
    body: JSON.stringify({ botId: sable.body?.bot?.id }),
  });
  // Seed the file so the receiver's write is an overwrite, which is exactly the
  // case the approval gate exists for.
  await call(owner, "/api/workspace/file", {
    method: "PUT",
    csrf,
    body: JSON.stringify({ path: "notes/handoff.txt", text: "original\n" }),
  });

  const askPromise = call(owner, `/api/conversations/${conversationId}/ask`, {
    method: "POST",
    csrf,
    body: JSON.stringify({ text: "ask atlas to update the notes", timeoutMs: 90_000 }),
  });

  // Wait for the receiver's approval to surface to the person.
  let approval;
  for (let attempt = 0; attempt < 120; attempt += 1) {
    const list = await call(owner, "/api/approvals");
    approval = (list.body?.items ?? []).find((item) => item.status === "pending" && item.tool === "write_file");
    if (approval) break;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  check("the delegated write surfaces an approval", Boolean(approval), true);
  check("the approval names the asking bot", approval?.viaBotId, atlasId);

  const decided = await call(owner, `/api/approvals/${encodeURIComponent(approval?.id ?? "")}/decision`, {
    method: "POST",
    csrf,
    body: JSON.stringify({ allow: true, scope: "session" }),
  });
  check("the approval is decided from the caller side", decided.status, 200);

  const asked = await askPromise;
  check("the parent run settles after the approval", asked.status, 200);
  check("the parent sees the receiver's answer", asked.body?.answer, "done");

  const file = await call(owner, "/api/workspace/file?path=notes/handoff.txt");
  check("the approved write happened", file.body?.text, "updated by atlas\n");
} catch (error) {
  console.error("APPROVAL TEST CRASHED", error);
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