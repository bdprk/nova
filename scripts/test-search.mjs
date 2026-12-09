/**
 * End-to-end transcript search test.
 *
 * Boots a real server against a scripted OpenAI-compatible provider, has one
 * account chat twice, and checks that /api/search finds the committed messages
 * and nothing from a second account.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";

const root = process.cwd();
const dataDir = mkdtempSync(join(tmpdir(), "nova-search-"));
const piDir = mkdtempSync(join(tmpdir(), "nova-search-pi-"));
const port = 4500 + Math.floor(Math.random() * 90);
const base = `http://127.0.0.1:${port}`;

const replies = [
  "The release ships on Friday after the migration check.",
  "Noted: keep the answer short.",
  "unused",
];
let replyIndex = 0;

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
  req.on("data", () => {});
  req.on("end", () => {
    const content = replies[Math.min(replyIndex, replies.length - 1)];
    replyIndex += 1;
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(sseCompletion(content));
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
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}  (${actual} vs ${expected})`);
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
      const probe = await fetch(`${base}/api/health`);
      if (probe.ok) {
        ready = true;
        break;
      }
    } catch {
      // still booting
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  if (!ready) throw new Error(`server never became ready\n${log}`);

  const alice = jar();
  const bob = jar();
  const aliceReg = await call(alice, "/api/auth/register", {
    method: "POST",
    body: JSON.stringify({ username: "alice", password: "hunter2hunter2" }),
  });
  check("alice registers", aliceReg.status, 201);
  const aliceCsrf = aliceReg.body?.csrf;

  const bobReg = await call(bob, "/api/auth/register", {
    method: "POST",
    body: JSON.stringify({ username: "bob", password: "hunter2hunter2" }),
  });
  check("bob registers", bobReg.status, 201);

  const chat = await call(alice, "/api/conversations", {
    method: "POST",
    csrf: aliceCsrf,
    body: JSON.stringify({ title: "Search fixture" }),
  });
  check("alice creates a conversation", chat.status, 201);
  const conversationId = chat.body?.conversation?.id;

  const answer = await call(alice, `/api/conversations/${conversationId}/ask`, {
    method: "POST",
    csrf: aliceCsrf,
    body: JSON.stringify({ text: "When does the release ship?", timeoutMs: 30_000 }),
  });
  check("the model answers", answer.status, 200);
  check("the answer is the scripted reply", answer.body?.answer?.includes("Friday"), true);

  const hits = await call(alice, "/api/search?q=friday");
  check("search answers", hits.status, 200);
  check("search finds the assistant reply", hits.body?.hits?.length, 1);
  check("the hit is an assistant message", hits.body?.hits?.[0]?.kind, "assistant");
  check("the hit belongs to the chat", hits.body?.hits?.[0]?.conversationId, conversationId);
  check("the excerpt keeps the match", hits.body?.hits?.[0]?.excerpt?.toLowerCase().includes("friday"), true);

  const userHits = await call(alice, "/api/search?q=RELEASE");
  check("search is case-insensitive and finds both sides", userHits.body?.hits?.length, 2);

  const multi = await call(alice, "/api/search?q=friday%20migration");
  check("multiple words are ANDed", multi.body?.hits?.length, 1);

  const partial = await call(alice, "/api/search?q=friday%20zzz-not-here");
  check("one missing word rejects the message", partial.body?.hits?.length, 0);

  const miss = await call(alice, "/api/search?q=zzz-not-here");
  check("an absent phrase finds nothing", miss.body?.hits?.length, 0);

  const bobHits = await call(bob, "/api/search?q=friday");
  check("bob cannot search alice's messages", bobHits.body?.hits?.length, 0);
} catch (error) {
  console.error("Search test failed:", error.message);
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
