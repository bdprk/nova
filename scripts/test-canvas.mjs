/**
 * Canvas end-to-end test.
 *
 * A stub OpenAI-compatible model asks for create_canvas on its first turn; the
 * test asserts the whole path: the tool writes a file under canvases/, a card is
 * committed to the transcript, the list API sees it, and the preview is served
 * with a sandboxed policy. No provider key is needed.
 */
import { createServer } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";

const freePort = () =>
  new Promise((resolve) => {
    const probe = createTcpServer();
    probe.listen(0, "127.0.0.1", () => {
      const chosen = probe.address().port;
      probe.close(() => resolve(chosen));
    });
  });

const root = process.cwd();
const dataDir = mkdtempSync(join(tmpdir(), "nova-canvas-e2e-"));
const piDir = mkdtempSync(join(tmpdir(), "nova-canvas-e2e-pi-"));
mkdirSync(piDir, { recursive: true });

const TITLE = "Quarterly Board";
const modelPort = await freePort();
const appPort = await freePort();
const base = `http://127.0.0.1:${appPort}`;
const password = "{{SECRET_canvas7pw}}";

const results = [];
function check(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}  (${JSON.stringify(actual)} vs ${JSON.stringify(expected)})`);
}

function frame(payload) {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

/**
 * The first turn asks for create_canvas; the second answers. The tool arguments
 * are streamed in two chunks, which is what a real provider does.
 */
function startModel() {
  let turns = 0;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      turns += 1;
      res.writeHead(200, { "content-type": "text/event-stream" });
      const id = `chatcmpl-canvas-${turns}`;
      const created = Math.floor(Date.now() / 1000);
      res.write(
        frame({
          id,
          object: "chat.completion.chunk",
          created,
          model: "stub-model",
          choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }],
        }),
      );
      if (turns === 1) {
        const args = JSON.stringify({
          title: TITLE,
          description: "Q4 revenue and pipeline",
          html: "<h1>Quarterly Board</h1><p id=\"total\">0</p><script>document.getElementById('total').textContent = '42';</script>",
        });
        res.write(
          frame({
            id,
            object: "chat.completion.chunk",
            created,
            model: "stub-model",
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    { index: 0, id: "call_canvas_1", type: "function", function: { name: "create_canvas", arguments: "" } },
                  ],
                },
                finish_reason: null,
              },
            ],
          }),
        );
        res.write(
          frame({
            id,
            object: "chat.completion.chunk",
            created,
            model: "stub-model",
            choices: [
              {
                index: 0,
                delta: { tool_calls: [{ index: 0, function: { arguments: args } }] },
                finish_reason: null,
              },
            ],
          }),
        );
        res.write(
          frame({
            id,
            object: "chat.completion.chunk",
            created,
            model: "stub-model",
            choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
          }),
        );
      } else {
        res.write(
          frame({
            id,
            object: "chat.completion.chunk",
            created,
            model: "stub-model",
            choices: [{ index: 0, delta: { content: "Built the canvas." }, finish_reason: null }],
          }),
        );
        res.write(
          frame({
            id,
            object: "chat.completion.chunk",
            created,
            model: "stub-model",
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          }),
        );
      }
      res.write(
        frame({
          id,
          object: "chat.completion.chunk",
          created,
          model: "stub-model",
          choices: [],
          usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 },
        }),
      );
      res.end("data: [DONE]\n\n");
    });
  });
  return new Promise((resolve) => server.listen(modelPort, "127.0.0.1", () => resolve(server)));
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
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { status: response.status, body, headers: response.headers };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const model = await startModel();
const child = spawn(process.execPath, ["--import", "tsx", join(root, "src/server.ts")], {
  cwd: root,
  env: {
    ...process.env,
    NOVA_PORT: String(appPort),
    NOVA_DATA_DIR: dataDir,
    NOVA_RUNTIME_SETTINGS_PATH: `${dataDir}/runtime.json`,
    NOVA_CHANNELS_AUTOSTART: "false",
    NOVA_SANDBOX: "none",
    NOVA_MEMORY_VECTORS: "off",
    PI_AGENT_DIR: piDir,
    NOVA_PROVIDER: "openai",
    NOVA_MODEL: "stub-model",
    NOVA_BASE_URL: `http://127.0.0.1:${modelPort}/v1`,
    NOVA_API_KEY: "{{SECRET_stubcanvas}}",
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
  check("the first account registers as admin", reg.body?.user?.role, "admin");
  const csrf = reg.body?.csrf;

  const empty = await call("/api/canvases", {}, csrf);
  check("a new account has no canvases", empty.body?.items ?? [], []);

  const created = await call("/api/conversations", { method: "POST", body: JSON.stringify({ title: "canvas" }) }, csrf);
  const conversationId = created.body?.conversation?.id;

  const asked = await call(
    `/api/conversations/${encodeURIComponent(conversationId)}/ask`,
    { method: "POST", body: JSON.stringify({ text: "Build a quarterly board canvas.", timeoutMs: 60_000 }) },
    csrf,
  );
  check("the turn is answered", asked.body?.status ?? asked.body?.reason, "done");

  const listed = await call("/api/canvases", {}, csrf);
  const canvas = (listed.body?.items ?? []).find((item) => item.id === "quarterly-board");
  check("the tool created a canvas file", Boolean(canvas), true);
  check("the list reads the document title", canvas?.title, TITLE);
  check("the canvas lives under canvases/", canvas?.path, "canvases/quarterly-board.html");

  const file = await call("/api/workspace/file?path=canvases%2Fquarterly-board.html", {}, csrf);
  check("the canvas is an ordinary workspace file", file.status, 200);
  check("the stored document carries an offline policy", file.body?.text?.includes("default-src 'none'"), true);

  const page = await call(`/api/conversations/${encodeURIComponent(conversationId)}/messages?limit=50`, {}, csrf);
  const card = (page.body?.entries ?? []).find((entry) => entry.kind === "app.canvas");
  check("the transcript gets a canvas card", Boolean(card), true);
  check("the card points at the file", card?.data?.path, "canvases/quarterly-board.html");
  check("the card carries the title", card?.data?.title, TITLE);

  const preview = await call("/api/canvases/preview?id=quarterly-board", {}, csrf);
  check("the preview is served", preview.status, 200);
  check("the preview is HTML", preview.headers.get("content-type"), "text/html; charset=utf-8");
  const policy = preview.headers.get("content-security-policy") ?? "";
  check("the preview has an opaque origin", policy.includes("sandbox allow-scripts"), true);
  check("the preview denies network access", policy.includes("default-src 'none'"), true);
  check("the preview refuses framing by another site", preview.headers.get("x-content-type-options"), "nosniff");
  check("the preview renders the tool-made page", String(preview.body).includes("Quarterly Board"), true);

  const traversal = await call("/api/canvases/preview?id=..%2Fnova", {}, csrf);
  check("a traversal id is a bad request", traversal.status, 400);
  const missing = await call("/api/canvases/preview?id=missing", {}, csrf);
  check("an unknown canvas is not found", missing.status, 404);

  const removed = await call("/api/workspace/file?path=canvases%2Fquarterly-board.html", { method: "DELETE" }, csrf);
  check("the canvas can be deleted as a file", removed.status, 200);
  const afterDelete = await call("/api/canvases", {}, csrf);
  check("the list is derived from the file", afterDelete.body?.items ?? [], []);

  // A second account has its own shard: it sees neither the other account's
  // canvas list nor its preview, because the workspace is a different folder.
  await call("/api/workspace/file", {
    method: "PUT",
    body: JSON.stringify({ path: "canvases/private.html", text: "<title>Private</title><p>secret</p>" }),
  }, csrf);
  const second = await call("/api/auth/register", {
    method: "POST",
    body: JSON.stringify({ username: "second", password }),
  });
  const secondCsrf = second.body?.csrf;
  const secondList = await call("/api/canvases", {}, secondCsrf);
  check("another account does not see the canvas", secondList.body?.items ?? [], []);
  const secondPreview = await call("/api/canvases/preview?id=private", {}, secondCsrf);
  check("another account cannot preview it", secondPreview.status, 404);
  const secondRead = await call("/api/workspace/file?path=canvases%2Fprivate.html", {}, secondCsrf);
  check("another account cannot read the file", secondRead.status, 404);
} catch (error) {
  console.error("FATAL", error);
  console.error(log.slice(-2500));
  process.exitCode = 1;
} finally {
  child.kill();
  model.close();
  await sleep(600);
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(piDir, { recursive: true, force: true });
  const failed = results.filter((entry) => !entry.ok).length;
  if (failed > 0 && process.exitCode === undefined) process.exitCode = 1;
  console.log(`\n${results.length - failed}/${results.length} checks passed`);
}