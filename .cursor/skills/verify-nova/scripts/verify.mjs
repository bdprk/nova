#!/usr/bin/env node
/**
 * verify-nova — drive a disposable nova instance through the browser.
 *
 * Commands:
 *   node .cursor/skills/verify-nova/scripts/verify.mjs doctor [--port=4317]
 *   node .cursor/skills/verify-nova/scripts/verify.mjs run --feature=workspace
 *   node .cursor/skills/verify-nova/scripts/verify.mjs run --feature=canvas
 *   node .cursor/skills/verify-nova/scripts/verify.mjs run --feature=chat
 *
 * `run` creates a throwaway data directory and Chrome profile, starts a local
 * OpenAI-compatible stub (the production boundary for the model), registers an
 * account, drives the real web UI, writes evidence under
 * `.cursor/skills/verify-nova/artifacts/`, and tears the instance down.
 */
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import WebSocket from "ws";

const skillRoot = resolve(import.meta.dirname, "..");
const repoRoot = resolve(skillRoot, "../../..");
const artifactsRoot = join(skillRoot, "artifacts");
const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));

const CHROME_CANDIDATES = [
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/snap/bin/chromium",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function arg(name, fallback) {
  const prefix = `--${name}=`;
  const hit = process.argv.find((value) => value.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : fallback;
}

function chromePath() {
  return CHROME_CANDIDATES.find((path) => existsSync(path));
}

function fail(message) {
  console.error(`FAIL  ${message}`);
  process.exitCode = 1;
}

async function doctor() {
  const port = Number(arg("port", "4317"));
  let ok = true;
  const major = Number(process.versions.node.split(".")[0]);
  console.log(`node: ${process.version}${major >= 24 ? "" : "  (needs >= 24)"}`);
  if (major < 24) ok = false;

  const chrome = chromePath();
  console.log(`chrome: ${chrome ?? "not found"}`);
  if (!chrome) ok = false;

  console.log(`repo: ${repoRoot} (nova ${pkg.version})`);
  if (!existsSync(join(repoRoot, "src", "server.ts"))) {
    console.log("server entry: missing src/server.ts");
    ok = false;
  } else {
    console.log("server entry: src/server.ts");
  }

  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(3_000) });
    const body = await response.json();
    if (body?.name !== "nova") {
      console.log(`port ${port}: occupied by ${JSON.stringify(body)} — not a nova instance`);
      ok = false;
    } else {
      console.log(`instance: nova ${port} ${JSON.stringify(body)}`);
    }
  } catch {
    console.log(`instance: none at ${port} (run will create an isolated one)`);
  }

  console.log(ok ? "DOCTOR OK" : "DOCTOR FAILED");
  if (!ok) process.exitCode = 1;
}

function killTree(child) {
  if (!child) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  } else {
    child.kill("SIGKILL");
  }
}

function sseFrame(payload) {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

/**
 * The model is an external service in production. The helper replaces only that
 * boundary with a local SSE server; every nova tool call and UI state below is
 * the real implementation.
 */
function startStub(feature) {
  let calls = 0;
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      if (!req.url?.endsWith("/chat/completions")) {
        res.writeHead(404).end();
        return;
      }
      let body = {};
      try {
        body = raw ? JSON.parse(raw) : {};
      } catch {
        // keep the default
      }
      const messages = Array.isArray(body.messages) ? body.messages : [];
      const lastUser = [...messages].reverse().find((message) => message?.role === "user");
      const text = typeof lastUser?.content === "string" ? lastUser.content : "";
      const hasToolResult = messages.some((message) => message?.role === "tool");
      calls += 1;
      const id = `chatcmpl-verify-${calls}`;
      const created = Math.floor(Date.now() / 1000);
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.write(
        sseFrame({
          id,
          object: "chat.completion.chunk",
          created,
          model: "verify-stub",
          choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }],
        }),
      );

      const wantsCanvas = feature === "canvas" && /canvas/i.test(text) && !hasToolResult;
      if (wantsCanvas) {
        const args = JSON.stringify({
          title: "Verify Board",
          description: "Created by the verification skill",
          html: "<h1>Verify Board</h1><p id=\"proof\">proof from the verification skill</p>",
        });
        res.write(
          sseFrame({
            id,
            object: "chat.completion.chunk",
            created,
            model: "verify-stub",
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_verify_canvas",
                      type: "function",
                      function: { name: "create_canvas", arguments: "" },
                    },
                  ],
                },
                finish_reason: null,
              },
            ],
          }),
        );
        res.write(
          sseFrame({
            id,
            object: "chat.completion.chunk",
            created,
            model: "verify-stub",
            choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: args } }] }, finish_reason: null }],
          }),
        );
        res.write(
          sseFrame({
            id,
            object: "chat.completion.chunk",
            created,
            model: "verify-stub",
            choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
          }),
        );
      } else {
        const answer = feature === "canvas" ? "Built the canvas." : "OK from the verification stub.";
        res.write(
          sseFrame({
            id,
            object: "chat.completion.chunk",
            created,
            model: "verify-stub",
            choices: [{ index: 0, delta: { content: answer }, finish_reason: null }],
          }),
        );
        res.write(
          sseFrame({
            id,
            object: "chat.completion.chunk",
            created,
            model: "verify-stub",
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          }),
        );
      }
      res.write(
        sseFrame({
          id,
          object: "chat.completion.chunk",
          created,
          model: "verify-stub",
          choices: [],
          usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 },
        }),
      );
      res.end("data: [DONE]\n\n");
    });
  });
  return new Promise((resolvePromise) => {
    server.listen(0, "127.0.0.1", () => resolvePromise({ server, port: server.address().port }));
  });
}

function reservePort() {
  return new Promise((resolvePromise) => {
    const probe = createServer();
    probe.listen(0, "127.0.0.1", () => {
      const port = probe.address().port;
      probe.close(() => resolvePromise(port));
    });
  });
}

async function waitFor(fn, label, attempts = 240) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const value = await Promise.resolve().then(fn).catch(() => undefined);
    if (value) return value;
    await sleep(150);
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function connect(debugPort) {
  const target = await waitFor(async () => {
    const list = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
    return list.find((entry) => entry.type === "page" && entry.webSocketDebuggerUrl);
  }, "Chrome", 500);
  const socket = new WebSocket(target.webSocketDebuggerUrl, { perMessageDeflate: false });
  await new Promise((resolvePromise, reject) => {
    socket.once("open", resolvePromise);
    socket.once("error", reject);
  });
  let nextId = 1;
  const pending = new Map();
  const events = [];
  socket.on("message", (raw) => {
    const message = JSON.parse(raw.toString());
    if (message.id && pending.has(message.id)) {
      const { resolve: done, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) reject(new Error(message.error.message));
      else done(message.result);
      return;
    }
    events.push(message);
  });
  return {
    events,
    send(method, params = {}) {
      const id = nextId++;
      socket.send(JSON.stringify({ id, method, params }));
      return new Promise((resolvePromise, reject) => pending.set(id, { resolve: resolvePromise, reject }));
    },
    close() {
      socket.close();
    },
  };
}

async function evaluate(cdp, expression) {
  const result = await cdp.send("Runtime.evaluate", {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.exception?.description || "evaluation failed");
  }
  return result.result?.value;
}

async function screenshot(cdp, path) {
  const { data } = await cdp.send("Page.captureScreenshot", { format: "png", fromSurface: true });
  writeFileSync(path, Buffer.from(data, "base64"));
}

async function run() {
  const feature = arg("feature", "workspace");
  if (!["workspace", "canvas", "chat", "memory"].includes(feature)) {
    throw new Error(`unknown --feature=${feature}; use workspace, canvas, chat or memory`);
  }
  if (!chromePath()) throw new Error("Chrome is not installed; install Chrome or point CHROME at it");

  const runRoot = mkdtempSync(join(tmpdir(), "nova-verify-"));
  const dataDir = join(runRoot, "data");
  const workspaceDir = join(runRoot, "workspace");
  const piDir = join(runRoot, "pi");
  const profileDir = join(runRoot, "chrome");
  for (const dir of [dataDir, workspaceDir, piDir, profileDir]) mkdirSync(dir, { recursive: true });

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const evidenceDir = join(artifactsRoot, `${stamp}-${feature}`);
  mkdirSync(evidenceDir, { recursive: true });
  const screenshotPath = join(evidenceDir, "screenshot.png");
  const evidencePath = join(evidenceDir, "evidence.json");
  const logPath = join(evidenceDir, "console.log");

  const stub = await startStub(feature);
  const port = await reservePort();
  const debugPort = await reservePort();

  let server;
  let chrome;
  let cdp;
  const consoleLines = [];
  let chromeLog = "";
  let evidence = { feature, ok: false, baseUrl: `http://127.0.0.1:${port}`, dataDir, evidenceDir };

  try {
    server = spawn(process.execPath, ["--import", "tsx", join(repoRoot, "src", "server.ts")], {
      cwd: repoRoot,
      env: {
        ...process.env,
        NOVA_PORT: String(port),
        NOVA_DATA_DIR: dataDir,
        NOVA_WORKSPACE: workspaceDir,
        NOVA_RUNTIME_SETTINGS_PATH: join(runRoot, "runtime.json"),
        NOVA_CHANNELS_AUTOSTART: "false",
        NOVA_SANDBOX: "none",
        NOVA_MEMORY_VECTORS: "off",
        NOVA_PROVIDER: "openai",
        NOVA_MODEL: "verify-stub",
        NOVA_BASE_URL: `http://127.0.0.1:${stub.port}/v1`,
        NOVA_API_KEY: "verify",
        PI_AGENT_DIR: piDir,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    server.stdout.on("data", (chunk) => consoleLines.push(`[server] ${chunk}`));
    server.stderr.on("data", (chunk) => consoleLines.push(`[server] ${chunk}`));
    await waitFor(async () => (await fetch(`${evidence.baseUrl}/api/health`)).ok, "nova health", 400);

    chrome = spawn(chromePath(), [
      "--headless=new",
      "--disable-gpu",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-extensions",
      "--hide-scrollbars",
      `--user-data-dir=${profileDir}`,
      `--remote-debugging-port=${debugPort}`,
      "about:blank",
    ], { stdio: ["ignore", "pipe", "pipe"] });
    chrome.stdout.on("data", (chunk) => (chromeLog += chunk));
    chrome.stderr.on("data", (chunk) => (chromeLog += chunk));
    chrome.on("error", (error) => (chromeLog += `\nspawn error: ${error.message}`));

    try {
      cdp = await connect(debugPort);
    } catch (error) {
      throw new Error(`${error instanceof Error ? error.message : String(error)}\nChrome log:\n${chromeLog.slice(-2000)}`);
    }
    await cdp.send("Runtime.enable");
    await cdp.send("Log.enable");
    await cdp.send("Page.enable");
    cdp.events.length = 0;
    await cdp.send("Page.navigate", { url: evidence.baseUrl });
    await waitFor(() => evaluate(cdp, "document.readyState === 'complete'"), "the first paint");
    await waitFor(() => evaluate(cdp, "!!document.querySelector('#authUsername')"), "the sign-in form");

    const registered = await evaluate(
      cdp,
      `fetch("/api/auth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ username: "verify", password: "verify-pass-123", displayName: "Verify" }),
      }).then(async (response) => ({ status: response.status, body: await response.json() }))`,
    );
    if (registered.status !== 201) throw new Error(`register failed: ${registered.status} ${JSON.stringify(registered.body)}`);

    await evaluate(cdp, "window.__novaReload = true");
    await cdp.send("Page.reload", { ignoreCache: true });
    await waitFor(
      () => evaluate(cdp, "!window.__novaReload && document.readyState === 'complete' && !!document.querySelector('#newChat')"),
      "the app shell",
    );

    if (feature === "workspace") {
      await evaluate(cdp, `document.querySelector('[data-drawer="workspace"]').click()`);
      await waitFor(() => evaluate(cdp, "!!document.querySelector('#wsNewName')"), "the workspace drawer");
      await evaluate(
        cdp,
        `(() => {
          const input = document.querySelector('#wsNewName');
          input.value = 'verify.md';
          input.dispatchEvent(new Event('input', { bubbles: true }));
          document.querySelector('#wsNewFile').click();
        })()`,
      );
      await waitFor(() => evaluate(cdp, "!!document.querySelector('#wsFileText')"), "the file editor");
      await evaluate(
        cdp,
        `(() => {
          const area = document.querySelector('#wsFileText');
          area.value = '# Verify\\n\\nproof from the verification skill\\n';
          area.dispatchEvent(new Event('input', { bubbles: true }));
          document.querySelector('#wsFileSave').click();
        })()`,
      );
      await waitFor(
        () => evaluate(cdp, "[...document.querySelectorAll('.ws-row')].some((row) => row.textContent.includes('verify.md'))"),
        "the saved file row",
      );
      await evaluate(
        cdp,
        `(() => {
          const input = document.querySelector('#wsSearchQuery');
          input.value = 'proof';
          input.dispatchEvent(new Event('input', { bubbles: true }));
          document.querySelector('#wsSearchRun').click();
        })()`,
      );
      const matches = await waitFor(
        () => evaluate(cdp, "document.querySelectorAll('.ws-match').length || 0"),
        "the workspace search results",
      );
      await evaluate(cdp, `document.querySelector('[data-ws-open="verify.md"]').click()`);
      await waitFor(() => evaluate(cdp, "!!document.querySelector('.ws-preview')"), "the markdown preview");
      const previewHeading = await evaluate(cdp, "document.querySelector('.ws-preview h1')?.textContent || ''");
      const upload = await evaluate(
        cdp,
        `(async () => {
          const file = new File(['drop proof'], 'drop.txt', { type: 'text/plain' });
          const data = new DataTransfer();
          data.items.add(file);
          const box = document.querySelector('#composerBox');
          box.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: data }));
          await new Promise((resolve) => setTimeout(resolve, 900));
          const value = document.querySelector('#input').value;
          const match = value.match(/@(uploads\\/[^\\s]+)/);
          const path = match ? match[1] : '';
          const body = path
            ? await fetch('/api/workspace/file?path=' + encodeURIComponent(path)).then((response) => response.json()).catch(() => null)
            : null;
          return { path, text: body?.text || '' };
        })()`,
      );
      if (upload.text !== 'drop proof') throw new Error(`composer drop failed: ${JSON.stringify(upload)}`);
      const userId = await waitFor(() => {
        const dir = join(dataDir, "users");
        if (!existsSync(dir)) return undefined;
        const names = [...readdirSync(dir)];
        return names[0];
      }, "the account shard");
      const diskText = readFileSync(join(dataDir, "users", userId, "workspace", "verify.md"), "utf8");
      evidence = {
        ...evidence,
        ok: true,
        entry: "Workspace drawer",
        checks: { matches, previewHeading, diskText: diskText.trim(), fileVisible: true, upload },
      };
    } else if (feature === "canvas") {
      await evaluate(
        cdp,
        `(() => {
          const input = document.querySelector('#input');
          input.value = 'Build a canvas called Verify Board.';
          input.dispatchEvent(new Event('input', { bubbles: true }));
          document.querySelector('#sendBtn').click();
        })()`,
      );
      await waitFor(() => evaluate(cdp, "!!document.querySelector('.canvas-entry')"), "the canvas transcript card", 600);
      const transcript = await evaluate(
        cdp,
        `(() => {
          const el = document.querySelector('.canvas-entry');
          return {
            title: el?.querySelector('strong')?.textContent || '',
            meta: el?.querySelector('.canvas-entry-copy span')?.textContent || '',
          };
        })()`,
      );
      await evaluate(cdp, `document.querySelector('[data-drawer="canvases"]').click()`);
      const card = await waitFor(
        () => evaluate(cdp, "document.querySelector('.canvas-card .canvas-card-title')?.textContent || ''"),
        "the canvas drawer card",
      );
      // Close the drawer before opening the page so the screenshot shows the
      // sandboxed canvas, not the drawer transition sitting above it.
      await evaluate(cdp, `document.querySelector('#drawerClose').click()`);
      await sleep(600);
      await evaluate(cdp, `document.querySelector('.canvas-entry-open')?.click()`);
      await waitFor(() => evaluate(cdp, "document.querySelector('#canvasViewer')?.hidden === false"), "the canvas viewer");
      await sleep(600);
      const viewerTitle = await evaluate(cdp, "document.querySelector('#canvasViewerTitle')?.textContent || ''");
      const frame = await evaluate(cdp, "document.querySelector('#canvasFrame')?.getAttribute('src') || ''");
      const sandbox = await evaluate(cdp, "document.querySelector('#canvasFrame')?.getAttribute('sandbox') || ''");
      const openTab = await evaluate(cdp, "document.querySelector('#canvasOpenTab')?.getAttribute('href') || ''");
      const userId = await waitFor(() => {
        const dir = join(dataDir, "users");
        if (!existsSync(dir)) return undefined;
        const names = [...readdirSync(dir)];
        return names[0];
      }, "the account shard");
      const canvasDir = join(dataDir, "users", userId, "workspace", "canvases");
      const files = existsSync(canvasDir) ? [...readdirSync(canvasDir)].filter((name) => name.endsWith(".html")) : [];
      let canvasHtml = "";
      if (files.length > 0) {
        canvasHtml = readFileSync(join(canvasDir, files[0]), "utf8");
        writeFileSync(join(evidenceDir, "canvas.html"), canvasHtml);
      }
      evidence = {
        ...evidence,
        ok: true,
        entry: "Chat → Canvas card (checked in drawer)",
        checks: {
          transcript,
          card,
          viewerTitle,
          frame,
          sandbox,
          openTab,
          canvasFiles: files,
          canvasHtml: {
            file: files[0] ?? null,
            bytes: Buffer.byteLength(canvasHtml, "utf8"),
            offlinePolicy: canvasHtml.includes("default-src 'none'"),
          },
        },
      };
    } else if (feature === "memory") {
      await evaluate(cdp, `document.querySelector('[data-drawer="memory"]').click()`);
      await waitFor(() => evaluate(cdp, "!!document.querySelector('#memoryText')"), "the memory drawer");
      await evaluate(
        cdp,
        `(() => {
          const text = document.querySelector('#memoryText');
          text.value = 'Verify memory: proof is kept in the artifacts directory.';
          text.dispatchEvent(new Event('input', { bubbles: true }));
          document.querySelector('#memoryKind').value = 'fact';
          document.querySelector('#addMemory').click();
        })()`,
      );
      const card = await waitFor(
        () => evaluate(cdp, "document.querySelector('#memoryList .memory-card .memory-text')?.textContent || ''"),
        "the memory card",
      );
      const apiItem = await evaluate(
        cdp,
        `fetch('/api/memory').then((response) => response.json()).then((body) => (body.items || []).find((item) => item.text.includes('Verify memory')) || null)`,
      );
      evidence = {
        ...evidence,
        ok: true,
        entry: "Memory drawer",
        checks: {
          card,
          apiListed: Boolean(apiItem),
          scope: apiItem?.scope ?? null,
          pending: apiItem?.pending ?? false,
        },
      };
    } else if (feature === "chat") {
      await evaluate(
        cdp,
        `(() => {
          const input = document.querySelector('#input');
          input.value = 'hello';
          input.dispatchEvent(new Event('input', { bubbles: true }));
          document.querySelector('#sendBtn').click();
        })()`,
      );
      const answer = await waitFor(
        () => evaluate(
          cdp,
          `(() => {
            const messages = [...document.querySelectorAll('.message.assistant[data-entry-id] .prose')];
            return messages.map((node) => node.textContent).find((text) => text.includes('verification stub')) || '';
          })()`,
        ),
        "the committed assistant reply",
        600,
      );
      const userText = await evaluate(
        cdp,
        `(() => [...document.querySelectorAll('.message.user .bubble')].map((node) => node.textContent).find((text) => text.includes('hello')) || '')()`,
      );
      const conversationId = await evaluate(cdp, "localStorage.getItem('nova.active') || ''");
      await evaluate(cdp, "window.__novaReload = true");
      await cdp.send("Page.reload", { ignoreCache: true });
      await waitFor(
        () => evaluate(cdp, "!window.__novaReload && document.readyState === 'complete' && !!document.querySelector('#newChat')"),
        "the reloaded app shell",
      );
      const persistedUser = await evaluate(
        cdp,
        `(() => [...document.querySelectorAll('.message.user .bubble')].map((node) => node.textContent).find((text) => text.includes('hello')) || '')()`,
      );
      const persistedAnswer = await evaluate(
        cdp,
        `(() => [...document.querySelectorAll('.message.assistant[data-entry-id] .prose')].map((node) => node.textContent).find((text) => text.includes('verification stub')) || '')()`,
      );
      const api = await evaluate(
        cdp,
        `fetch('/api/conversations/${encodeURIComponent(conversationId)}/messages?limit=20').then((response) => response.json())`,
      );
      const entries = Array.isArray(api?.entries) ? api.entries : [];
      const apiHasUser = entries.some(
        (entry) => entry.kind === "pi.user" && JSON.stringify(entry.model?.[0]?.content ?? "").includes("hello"),
      );
      const apiHasAssistant = entries.some(
        (entry) => entry.kind === "pi.assistant" && JSON.stringify(entry.model?.[0]?.content ?? "").includes("verification stub"),
      );
      evidence = {
        ...evidence,
        ok: true,
        entry: "Composer",
        checks: {
          answer,
          userText,
          conversationId,
          persistedUser,
          persistedAnswer,
          api: { user: apiHasUser, assistant: apiHasAssistant, kinds: entries.map((entry) => entry.kind) },
        },
      };
    }

    const uncaught = cdp.events.filter((event) => event.method === "Runtime.exceptionThrown");
    if (uncaught.length > 0) {
      evidence = { ...evidence, ok: false, error: "uncaught page error", pageErrors: uncaught };
    }
    await screenshot(cdp, screenshotPath);
  } catch (error) {
    evidence = { ...evidence, ok: false, error: error instanceof Error ? error.message : String(error) };
    if (cdp) await screenshot(cdp, screenshotPath).catch(() => undefined);
    throw error;
  } finally {
    writeFileSync(evidencePath, JSON.stringify(evidence, null, 2));
    const runtimeErrors = cdp
      ? cdp.events.filter((event) => event.method === "Runtime.exceptionThrown").map((event) => JSON.stringify(event.params))
      : [];
    writeFileSync(logPath, [...consoleLines, ...runtimeErrors].join("\n"));
    cdp?.close();
    killTree(chrome);
    killTree(server);
    stub.server.close();
    await sleep(500);
    try {
      rmSync(runRoot, { recursive: true, force: true });
    } catch {
      // A leftover temp directory is not a proof failure.
    }
    console.log(`evidence: ${evidencePath}`);
    console.log(`screenshot: ${screenshotPath}`);
  }
  if (!evidence.ok) process.exitCode = 1;
}

const command = process.argv[2] || "run";
try {
  if (command === "doctor") await doctor();
  else if (command === "run") await run();
  else {
    console.error("usage: verify.mjs doctor [--port=4317] | run [--feature=workspace|canvas|chat]");
    process.exitCode = 2;
  }
} catch (error) {
  console.error(`FAIL  ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}