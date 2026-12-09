/**
 * End-to-end Telegram round trip against local stand-ins.
 *
 * This drives the parts that a unit test cannot: a real `grammy` long-poll
 * loop, nova's real inbound handling (owner claim, dedupe, store, agent turn)
 * and the real outbound send. Telegram's Bot API and the model are both
 * replaced by local servers, so no credential is needed and nothing leaves the
 * machine.
 *
 * It is what proves "an IM message becomes a reply", as distinct from
 * `test:channels`, which only proves each adapter can reach its platform.
 *
 *   node scripts/test-telegram-loop.mjs
 */
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";

const root = process.cwd();
const dataDir = mkdtempSync(join(tmpdir(), "nova-tg-"));
const piDir = mkdtempSync(join(tmpdir(), "nova-tg-pi-"));
mkdirSync(piDir, { recursive: true });

const modelPort = 4900 + Math.floor(Math.random() * 20);
const botApiPort = 4920 + Math.floor(Math.random() * 20);
const appPort = 4940 + Math.floor(Math.random() * 30);
const base = `http://127.0.0.1:${appPort}`;
const botApiRoot = `http://127.0.0.1:${botApiPort}`;
const password = "{{SECRET_tg7k2mq9}}";
const chatId = 424242;
const senderId = 777001;
const inboundText = "帮我记住：周五部署到 VPS";
const expectedReply = "已经记住了。";

const results = [];
function check(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}  (${JSON.stringify(actual)} vs ${JSON.stringify(expected)})`);
}

/** Collects what the bot sends back, so the outbound path is observable. */
const sent = [];
let updateDelivered = false;
let initialised = false;

function telegramStub() {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", botApiRoot);
      const method = url.pathname.split("/").pop() ?? "";
      const reply = (body) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };

      if (method === "getMe") {
        return reply({ ok: true, result: { id: 1, is_bot: true, first_name: "Nova", username: "nova_test_bot" } });
      }
      if (method === "deleteWebhook" || method === "getUpdates" && updateDelivered) {
        // Long polling: once the one update is delivered, hold the request open
        // the way Telegram does rather than spinning.
        if (method === "getUpdates") {
          return setTimeout(() => reply({ ok: true, result: [] }), 3000);
        }
        return reply({ ok: true, result: true });
      }
      if (method === "getUpdates") {
        // grammy asks once while initialising (to learn the update offset)
        // before it starts the long-poll loop; that first call must be empty,
        // or the real update is consumed by a request whose result is ignored.
        if (!initialised) {
          initialised = true;
          return reply({ ok: true, result: [] });
        }
        updateDelivered = true;
        return reply({
          ok: true,
          result: [
            {
              update_id: 1,
              message: {
                message_id: 10,
                date: Math.floor(Date.now() / 1000),
                text: inboundText,
                chat: { id: chatId, type: "private" },
                from: { id: senderId, is_bot: false, first_name: "Owner" },
              },
            },
          ],
        });
      }
      if (method === "sendChatAction") return reply({ ok: true, result: true });
      if (method === "sendMessage") {
        let raw = "";
        req.on("data", (chunk) => (raw += chunk));
        req.on("end", () => {
          sent.push({ method, body: JSON.parse(raw || "{}") });
          reply({ ok: true, result: { message_id: 11, date: Math.floor(Date.now() / 1000), chat: { id: chatId, type: "private" }, text: "" } });
        });
        return;
      }
      // Anything else (setMyCommands, getWebhookInfo, …) is accepted.
      let raw = "";
      req.on("data", (chunk) => (raw += chunk));
      req.on("end", () => reply({ ok: true, result: true }));
    });
    server.listen(botApiPort, "127.0.0.1", () => resolve(server));
  });
}

function modelStub() {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      req.on("data", () => {});
      req.on("end", () => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        const id = "chatcmpl-tg";
        const created = Math.floor(Date.now() / 1000);
        res.write(`data: {"id":"${id}","object":"chat.completion.chunk","created":${created},"model":"stub-model","choices":[{"index":0,"delta":{"role":"assistant","content":"${expectedReply}"},"finish_reason":null}]}\n\n`);
        res.write(`data: {"id":"${id}","object":"chat.completion.chunk","created":${created},"model":"stub-model","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n`);
        res.write(`data: {"id":"${id}","object":"chat.completion.chunk","created":${created},"model":"stub-model","choices":[],"usage":{"prompt_tokens":10,"completion_tokens":5,"total_tokens":15}}\n\n`);
        res.end("data: [DONE]\n\n");
      });
    });
    server.listen(modelPort, "127.0.0.1", () => resolve(server));
  });
}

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
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const telegram = await telegramStub();
const model = await modelStub();
const child = spawn(process.execPath, ["--import", "tsx", join(root, "src/server.ts")], {
  cwd: root,
  env: {
    ...process.env,
    NOVA_PORT: String(appPort),
    NOVA_DATA_DIR: dataDir,
    // Tests must not read the operator runtime file; its paths would win over
    // the throwaway directory this script chose.
    NOVA_RUNTIME_SETTINGS_PATH: `${dataDir}/runtime.json`,
    NOVA_CHANNELS_AUTOSTART: "false",
    NOVA_SANDBOX: "none",
    NOVA_MEMORY_VECTORS: "lexical",
    PI_AGENT_DIR: piDir,
    NOVA_PROVIDER: "openai",
    NOVA_MODEL: "stub-model",
    NOVA_BASE_URL: `http://127.0.0.1:${modelPort}/v1`,
    NOVA_API_KEY: "{{SECRET_stub3m1v}}",
  },
  stdio: ["ignore", "pipe", "pipe"],
});
let log = "";
child.stdout.on("data", (chunk) => (log += chunk));
child.stderr.on("data", (chunk) => (log += chunk));

try {
  let healthy = false;
  for (let attempt = 0; attempt < 200; attempt += 1) {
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
  const csrf = reg.body?.csrf;
  check("the account is ready", reg.status, 201);

  const saved = await call(
    "/api/channels/telegram",
    { method: "PUT", body: JSON.stringify({ botToken: "{{SECRET_tg9x2kd4}}", apiRoot: botApiRoot }) },
    csrf,
  );
  check("the channel config is stored", saved.status, 200);
  // The probe must reach the stand-in as well, so a wrong API root fails here
  // rather than only inside the long-poll loop.
  const probe = await call("/api/channels/telegram/probe", { method: "POST", body: JSON.stringify({ apiRoot: botApiRoot }) }, csrf);
  check("the stored credentials probe successfully", probe.body?.probe?.ok, true);
  const started = await call("/api/channels/telegram/start", { method: "POST" }, csrf);
  check("the adapter starts its poll loop", started.status, 200);

  let reply;
  for (let attempt = 0; attempt < 120; attempt += 1) {
    reply = sent.find((entry) => entry.method === "sendMessage");
    if (reply !== undefined) break;
    await sleep(250);
  }
  check("an inbound message produces an outbound reply", reply !== undefined, true);
  check("the reply reaches the same chat", String(reply?.body?.chat_id), String(chatId));
  check("the reply carries the model's answer", reply?.body?.text, expectedReply);

  const bootstrap = await call("/api/bootstrap", {}, csrf);
  const channel = bootstrap.body?.channels?.find((entry) => entry.id === "telegram");
  check("the channel reports connected", channel?.status, "connected");
  // Each account gets its own shard, so the owner claim lives in that shard's
  // channel config, not at the top-level data dir.
  const shard = readdirSync(join(dataDir, "users"))[0];
  const ownerConfig = JSON.parse(readFileSync(join(dataDir, "users", shard, "channels", "channels.json"), "utf8"));
  check("the inbound sender became the owner", ownerConfig.owners?.telegram, String(senderId));
} catch (error) {
  console.error("FATAL", error);
  console.error(log.slice(-2500));
  process.exitCode = 1;
} finally {
  child.kill();
  telegram.close();
  model.close();
  await sleep(800);
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(piDir, { recursive: true, force: true });
  const failed = results.filter((entry) => !entry.ok).length;
  if (failed > 0) process.exitCode = 1;
  console.log(`\n${results.length - failed}/${results.length} checks passed`);
}






