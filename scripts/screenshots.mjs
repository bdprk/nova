/**
 * Regenerate the README screenshots from a real instance.
 *
 * Boots a throwaway server, seeds memory items (including one superseded by a
 * revision and one expired), two goals (one in progress, one finished with
 * evidence) and a small workspace, then drives headless Chrome over the
 * DevTools protocol to capture the drawers. Nothing here is a mockup: every
 * pixel comes from the same web client a user loads.
 *
 * Chrome is skipped (exit 0 with a notice) when it is not installed.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { createServer as createTcpServer } from "node:net";
import { existsSync } from "node:fs";
import WebSocket from "ws";

const CHROME_CANDIDATES = [
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  "/usr/bin/google-chrome",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
];

const chrome = CHROME_CANDIDATES.find((path) => existsSync(path));
if (!chrome) {
  console.log("SKIP  Chrome is not installed; screenshots not regenerated.");
  process.exit(0);
}

const root = process.cwd();
const outDir = join(root, "docs", "screenshots");
mkdirSync(outDir, { recursive: true });

const dataDir = mkdtempSync(join(tmpdir(), "nova-shot-"));
const piDir = mkdtempSync(join(tmpdir(), "nova-shot-pi-"));
const profileDir = mkdtempSync(join(tmpdir(), "nova-shot-chrome-"));
const freePort = () =>
  new Promise((resolve) => {
    const probe = createTcpServer();
    probe.listen(0, "127.0.0.1", () => {
      const chosen = probe.address().port;
      probe.close(() => resolve(chosen));
    });
  });

// Windows excludes whole TCP ranges (Hyper-V), so arithmetic like
// `port + 200` can land on a port Chrome cannot use. Let the OS choose both.
const port = await freePort();
const debugPort = await freePort();
const base = `http://127.0.0.1:${port}`;
const password = "{{SECRET_shot5r2m8x}}";

const server = spawn(process.execPath, ["--import", "tsx", join(root, "src/server.ts")], {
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
    NOVA_API_KEY: "{{SECRET_shot3kq7wv}}",
    PI_AGENT_DIR: piDir,
  },
  stdio: ["ignore", "pipe", "pipe"],
});
let serverLog = "";
server.stdout.on("data", (chunk) => (serverLog += chunk));
server.stderr.on("data", (chunk) => (serverLog += chunk));

const browser = spawn(
  chrome,
  [
    "--headless=new",
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-extensions",
    "--hide-scrollbars",
    `--user-data-dir=${profileDir}`,
    `--remote-debugging-port=${debugPort}`,
    "about:blank",
  ],
  { stdio: "ignore" },
);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(fn, label, attempts = 160) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const value = await fn().catch(() => undefined);
    if (value) return value;
    await sleep(150);
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function connect() {
  const target = await waitFor(async () => {
    const list = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
    return list.find((entry) => entry.type === "page" && entry.webSocketDebuggerUrl);
  }, "the Chrome page target");
  const socket = new WebSocket(target.webSocketDebuggerUrl, { perMessageDeflate: false });
  await new Promise((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });
  let nextId = 1;
  const pending = new Map();
  socket.on("message", (raw) => {
    const message = JSON.parse(raw.toString());
    if (message.id && pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) reject(new Error(message.error.message));
      else resolve(message.result);
    }
  });
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      socket.send(JSON.stringify({ id, method, params }));
    });
  return { send, close: () => socket.close() };
}

async function evaluate(cdp, expression) {
  const result = await cdp.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.exception?.description || "evaluation failed");
  }
  return result.result?.value;
}

async function shot(cdp, name, size) {
  // The drawers scroll inside the viewport, so a viewport-sized capture cuts
  // off the part of the list that shows revisions and expiry. Measure the real
  // page height first and capture the full surface.
  const width = size?.width ?? 1120;
  const height = size?.height ?? (await evaluate(
    cdp,
    "Math.min(2400, Math.max(720, Math.ceil(document.querySelector('#drawerBody')?.scrollHeight || 0) + 120))",
  ));
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width,
    height,
    deviceScaleFactor: size?.scale ?? 1,
    mobile: size?.mobile ?? false,
  });
  await sleep(350);
  const { data } = await cdp.send("Page.captureScreenshot", { format: "png", fromSurface: true });
  const file = join(outDir, `${name}.png`);
  writeFileSync(file, Buffer.from(data, "base64"));
  console.log(`wrote ${file}`);
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width: 1120,
    height: 720,
    deviceScaleFactor: 1,
    mobile: false,
  });
}

let cdp;
try {
  await waitFor(async () => (await fetch(`${base}/api/health`)).ok, "the server");
  cdp = await connect();
  await cdp.send("Runtime.enable");
  await cdp.send("Page.enable");
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width: 1120,
    height: 720,
    deviceScaleFactor: 1,
    mobile: false,
  });

  await cdp.send("Page.navigate", { url: base });
  await waitFor(() => evaluate(cdp, "document.readyState === 'complete'"), "the first paint");

  const registered = await evaluate(
    cdp,
    `fetch("/api/auth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify({ username: "screenshots", password: ${JSON.stringify(password)} }),
    }).then(async (response) => ({ status: response.status, body: await response.json() }))`,
  );
  if (registered.status !== 201) throw new Error(`registration failed: ${JSON.stringify(registered.body)}`);
  const csrf = registered.body.csrf;

  const seeded = await evaluate(
    cdp,
    `(async () => {
      const csrf = ${JSON.stringify(csrf)};
      const call = (path, method, body) =>
        fetch(path, {
          method,
          headers: { "content-type": "application/json", "x-nova-csrf": csrf },
          credentials: "same-origin",
          body: body === undefined ? undefined : JSON.stringify(body),
        }).then(async (response) => ({ status: response.status, body: await response.json().catch(() => null) }));

      await call("/api/admin/model", "PUT", { provider: "openai", model: "test-model", apiKey: "test-key" });

      const sable = (await call("/api/bots", "POST", {
        name: "Sable",
        description: "技术编辑，把草稿整理成能直接发的文章",
        identity: "You are Sable, a precise technical editor for Chinese and English drafts.",
        soul: "Direct and calm. Lead with the conclusion, then the reason.",
        agents: "Read the draft first. Keep the author's voice. Never invent facts.",
        tools: "Use workspace tools to read the draft; do not guess file contents.",
        promptMode: "append",
        avatarEmoji: "✎",
        color: "#7c3aed",
      })).body.bot;
      const atlas = (await call("/api/bots", "POST", {
        name: "Atlas",
        description: "运维搭档，盯部署、日志和服务器状态",
        identity: "You are Atlas, an operations assistant.",
        soul: "Terse, evidence-first.",
        agents: "Check the sandbox before claiming a command ran.",
        color: "#0f766e",
      })).body.bot;

      const desk = (await call("/api/groups", "POST", {
        name: "Desk",
        description: "写作与运维两个搭档，@名字 指定谁回答",
        botIds: [sable?.id, atlas?.id].filter(Boolean),
        defaultBotId: sable?.id,
      })).body.group;

      const remember = async (item) => (await call("/api/memory", "POST", item)).body.item;

      await remember({
        text: "The user prefers concise Chinese answers, conclusion first.",
        kind: "preference",
        scope: "global",
        tags: ["style"],
      });
      await remember({
        text: "The user ships releases on Fridays after the checklist passes.",
        kind: "procedure",
        scope: "global",
        tags: ["release"],
      });
      const oldDeploy = await remember({
        text: "The user's deploy target is a single VPS.",
        kind: "fact",
        scope: "global",
        tags: ["deploy"],
      });
      await remember({
        text: "The user's deploy target moved to two VPS nodes behind a proxy.",
        kind: "fact",
        scope: "global",
        tags: ["deploy"],
        supersedes: [oldDeploy.id],
      });
      const expired = await remember({
        text: "The user is evaluating a trial plan until the end of the month.",
        kind: "fact",
        scope: "global",
        tags: ["billing"],
      });
      await call("/api/memory/" + encodeURIComponent(expired.id), "PATCH", {
        validUntil: Date.now() - 24 * 60 * 60 * 1000,
      });

      const active = (await call("/api/goals", "POST", {
        title: "Ship the personal site v1",
        objective: "The site is reachable from the public internet with an about page, a project list and contact details.",
        criteria: ["DNS resolves", "Readable on mobile"],
        turns: 20,
      })).body.goal;
      await call("/api/goals/" + active.id + "/evidence", "POST", {
        text: "Draft deployed to staging",
        kind: "note",
      });

      const done = (await call("/api/goals", "POST", {
        title: "Cut the 0.1.0 release",
        objective: "A tagged release exists with notes and a passing test run.",
        criteria: ["Tag pushed", "Release notes written"],
      })).body.goal;
      for (const criterion of done.criteria) {
        await call("/api/goals/" + done.id + "/criterion", "POST", { criterionId: criterion.id, done: true });
      }
      await call("/api/goals/" + done.id + "/evidence", "POST", { text: "v0.1.0 tagged", kind: "check" });
      await call("/api/goals/" + done.id + "/status", "POST", { status: "done" });

      await call("/api/workspace/file", "PUT", {
        path: "notes/release.md",
        text: [
          "# Release checklist",
          "",
          "1. Run the full test suite.",
          "2. Tag the commit and push the tag.",
          "3. Post the notes in the team channel.",
          "",
          "The agent reads this file on its next turn.",
        ].join("\\n"),
      });
      await call("/api/workspace/file", "PUT", {
        path: "notes/ideas.md",
        text: "# Ideas\\n\\n- A weekly digest routine.\\n- A skill for release notes.\\n",
      });
      await call("/api/workspace/file", "PUT", {
        path: "canvases/release-board.html",
        text: [
          "<!doctype html>",
          '<html lang="en">',
          "<head>",
          '<meta charset="utf-8">',
          "<title>Release board</title>",
          "<style>",
          "  * { box-sizing: border-box; }",
          "  body { margin: 0; padding: 30px 34px; background: #f6f7f9; color: #111827; font-family: ui-sans-serif, system-ui, sans-serif; }",
          "  header { display: flex; align-items: flex-end; justify-content: space-between; gap: 16px; margin-bottom: 20px; }",
          "  h1 { margin: 0; font-size: 24px; letter-spacing: -0.02em; }",
          '  .sub { margin: 6px 0 0; color: #6b7280; font-size: 13px; }',
          '  .stamp { color: #6b7280; font-size: 12px; }',
          "  .grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 14px; }",
          "  .card { padding: 18px; border: 1px solid #e5e7eb; border-radius: 16px; background: #fff; }",
          "  .tag { display: inline-block; padding: 3px 9px; border-radius: 999px; font-size: 11px; font-weight: 600; letter-spacing: 0.02em; }",
          "  .ready { background: #e8f7ee; color: #166534; }",
          "  .work { background: #eef2ff; color: #3730a3; }",
          "  .hold { background: #fff7e6; color: #92400e; }",
          "  h2 { margin: 12px 0 6px; font-size: 16px; }",
          "  p { margin: 0; color: #6b7280; font-size: 13px; line-height: 1.55; }",
          "  .bar { height: 7px; margin-top: 16px; overflow: hidden; border-radius: 999px; background: #eef0f3; }",
          "  .bar span { display: block; height: 100%; border-radius: 999px; background: #111827; }",
          '  .foot { margin-top: 18px; color: #9ca3af; font-size: 11px; }',
          "</style>",
          "</head>",
          "<body>",
          "  <header>",
          '    <div><h1>Release board</h1><p class="sub">A canvas the agent built and the owner keeps using.</p></div>',
          '    <span class="stamp">Updated today · owner-only</span>',
          "  </header>",
          '  <main class="grid">',
          '    <section class="card"><span class="tag ready">Ready</span><h2>v0.1.0</h2><p>Tests green, notes drafted, installer built.</p><div class="bar"><span style="width:100%"></span></div></section>',
          '    <section class="card"><span class="tag work">In progress</span><h2>Release notes</h2><p>Two of three sections written; waiting on the changelog.</p><div class="bar"><span style="width:66%"></span></div></section>',
          '    <section class="card"><span class="tag hold">Blocked</span><h2>Publish</h2><p>Needs the owner’s approval before the tag is pushed.</p><div class="bar"><span style="width:24%"></span></div></section>',
          "  </main>",
          '  <p class="foot">Rendered in an opaque-origin frame. No network, no app access.</p>',
          "</body>",
          "</html>",
        ].join("\\n"),
      });

      return {
        active: active.id,
        done: done.id,
        bots: [sable?.id, atlas?.id].filter(Boolean),
        group: desk?.id,
      };
    })()`,
  );
  if (!seeded?.active) throw new Error("seeding failed");

  await cdp.send("Page.reload", { ignoreCache: true });
  // `#nav` is static markup, so it is present before app.js binds any listener.
  // The chat list is rendered only after a successful bootstrap, which makes it
  // the real "the client is live" signal.
  await waitFor(() => evaluate(cdp, "document.querySelectorAll('#chatList .chat-item').length >= 1"), "the chat list");

  await evaluate(cdp, `document.querySelector('[data-drawer="memory"]').click()`);
  await sleep(900);
  await shot(cdp, "memory");

  await evaluate(cdp, `document.querySelector('[data-drawer="goals"]').click()`);
  await sleep(900);
  await shot(cdp, "goals");

  await evaluate(cdp, `document.querySelector('#drawerClose')?.click()`);
  await sleep(500);
  await evaluate(cdp, `document.querySelector('[data-drawer="workspace"]').click()`);
  await waitFor(
    () => evaluate(cdp, "document.querySelectorAll('#drawerBody [data-ws-open]').length >= 1"),
    "the workspace listing",
  );
  await evaluate(cdp, `document.querySelector('[data-ws-open="notes"]').click()`);
  await waitFor(
    () => evaluate(cdp, `!!document.querySelector('#drawerBody [data-ws-open="notes/release.md"]')`),
    "the notes folder",
  );
  await evaluate(cdp, `document.querySelector('[data-ws-open="notes/release.md"]').click()`);
  await waitFor(
    () => evaluate(cdp, "!!document.querySelector('#drawerBody .ws-preview')"),
    "the markdown preview",
  );
  await sleep(500);
  await shot(cdp, "workspace");

  // The admin surface is the one view that needs a second account to be
  // meaningful: the member list shows presence, and the audit trail resolves
  // actor ids back to names, so seed one teammate before capturing it.
  await evaluate(cdp, `document.querySelector('#drawerClose')?.click()`);
  await sleep(400);

  // The canvas is the one capture that shows a page the agent built, not a
  // drawer of links: open the seeded release board in the sandboxed viewer.
  await evaluate(cdp, `document.querySelector('[data-drawer="canvases"]').click()`);
  await waitFor(
    () => evaluate(cdp, "!!document.querySelector('#drawerBody .canvas-card')"),
    "the canvas list",
  );
  await sleep(300);
  await evaluate(cdp, `document.querySelector('#drawerBody .canvas-card').click()`);
  await waitFor(
    () => evaluate(cdp, "document.querySelector('#canvasViewer')?.hidden === false"),
    "the canvas viewer",
  );
  await sleep(800);
  await shot(cdp, "canvas", { width: 1120, height: 720 });
  await evaluate(cdp, `document.querySelector('#canvasClose')?.click()`);
  await sleep(300);
  await evaluate(cdp, `document.querySelector('#drawerClose')?.click()`);
  await sleep(400);

  // The Bot drawer is the product's identity surface: bind the open
  // conversation to Sable first so the rail and the topbar show a real
  // specialist rather than the default assistant.
  await evaluate(
    cdp,
    `(async () => {
      const csrf = await fetch("/api/auth/me").then((response) => response.json()).then((body) => body.csrf);
      const boot = await fetch("/api/bootstrap").then((response) => response.json());
      const conversation = boot.conversations.find((entry) => !entry.archived);
      const sable = boot.bots.find((bot) => bot.name === "Sable");
      if (!conversation || !sable) return false;
      await fetch("/api/conversations/" + encodeURIComponent(conversation.id) + "/bot", {
        method: "PUT",
        headers: { "content-type": "application/json", "x-nova-csrf": csrf },
        credentials: "same-origin",
        body: JSON.stringify({ botId: sable.id }),
      });
      return true;
    })()`,
  );
  await cdp.send("Page.reload", { ignoreCache: true });
  await waitFor(() => evaluate(cdp, "document.querySelectorAll('#botList .bot-row').length >= 3"), "the bot rail");
  await waitFor(
    async () => {
      await evaluate(cdp, `document.querySelector('#botManage')?.click()`);
      return evaluate(cdp, "document.querySelectorAll('#drawerBody .bot-card').length >= 3");
    },
    "the bot drawer",
  );
  await sleep(500);
  await shot(cdp, "bots");

  // The create panel is the identity surface a new user meets first: a name,
  // a glyph grid, a colour strip, and a live preview.
  await evaluate(cdp, `document.querySelector("#botNew")?.click()`);
  await sleep(500);
  await evaluate(
    cdp,
    `(() => {
      const name = document.querySelector("#botName");
      name.value = "Mira";
      name.dispatchEvent(new Event("input", { bubbles: true }));
      document.querySelector('[data-bot-glyph="◐"]')?.click();
      document.querySelector('[data-bot-swatch="#0e7490"]')?.click();
      return true;
    })()`,
  );
  await sleep(500);
  await shot(cdp, "bot-create");
  await evaluate(cdp, `document.querySelector("#botCancel")?.click()`);
  await sleep(300);

  await evaluate(cdp, `document.querySelector("#botCancel")?.click()`);
  await sleep(400);

  await evaluate(cdp, `document.querySelector('#drawerClose')?.click()`);
  await sleep(500);

  // Group chat: bind the open chat to the seeded group so the capture shows
  // the group row in the rail, the switcher on the group, the member strip
  // above the composer, and a mention being drafted.
  await evaluate(
    cdp,
    `(async () => {
      const csrf = await fetch("/api/auth/me").then((response) => response.json()).then((body) => body.csrf);
      const boot = await fetch("/api/bootstrap").then((response) => response.json());
      const conversation = boot.conversations.find((entry) => !entry.archived);
      const group = boot.groups?.find((entry) => entry.name === "Desk") ?? boot.groups?.[0];
      if (!conversation || !group) return false;
      await fetch("/api/conversations/" + encodeURIComponent(conversation.id) + "/group", {
        method: "PUT",
        headers: { "content-type": "application/json", "x-nova-csrf": csrf },
        credentials: "same-origin",
        body: JSON.stringify({ groupId: group.id }),
      });
      return true;
    })()`,
  );
  await cdp.send("Page.reload", { ignoreCache: true });
  await waitFor(
    () => evaluate(cdp, "document.querySelectorAll('#composerMembers .member-chip').length === 2"),
    "the group member strip",
  );
  await evaluate(
    cdp,
    `(() => {
      const input = document.querySelector('#input');
      input.value = "@Atlas 把今天的部署日志整理成三点";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.focus();
      return true;
    })()`,
  );
  await sleep(600);
  await shot(cdp, "group");

  await waitFor(
    async () => {
      await evaluate(cdp, `document.querySelector('[data-drawer="channels"]')?.click()`);
      return evaluate(cdp, "document.querySelectorAll('#drawerBody [data-channel-open]').length === 7");
    },
    "the channel drawer",
  );
  // Open one channel so the capture shows both the collapsed rail and what a
  // real credential form looks like once it is picked.
  await evaluate(
    cdp,
    `(async () => {
      document.querySelector('[data-channel-open="telegram"]')?.click();
      for (let attempt = 0; attempt < 40; attempt += 1) {
        if (document.querySelector("[data-channel-probe]")) return true;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return false;
    })()`,
  );
  await sleep(500);
  await shot(cdp, "channels");
  await evaluate(cdp, `document.querySelector('#drawerClose')?.click()`);
  await sleep(500);
  const teammate = await evaluate(
    cdp,
    `fetch("/api/auth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify({ username: "teammate", password: ${JSON.stringify(password)}, displayName: "林可" }),
    }).then((response) => response.status)`,
  );
  if (teammate !== 201) throw new Error(`teammate registration failed: ${teammate}`);
  // Signing the teammate in writes a `login` audit row, which is what makes
  // the trail show a resolved name rather than a raw id.
  await evaluate(
    cdp,
    `fetch("/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify({ username: "teammate", password: ${JSON.stringify(password)} }),
    }).then((response) => response.status)`,
  );
  await evaluate(
    cdp,
    `fetch("/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify({ username: "screenshots", password: ${JSON.stringify(password)} }),
    }).then((response) => response.status)`,
  );
  await cdp.send("Page.reload", { ignoreCache: true });
  await waitFor(() => evaluate(cdp, "document.querySelectorAll('#chatList .chat-item').length >= 1"), "the chat list");
  // The reload above restores the admin session, but the settings button only
  // opens the drawer after app.js has bound its listeners. Wait for the chat
  // list again (it is rendered from bootstrap) before clicking, and retry the
  // click until the member list actually appears.
  await waitFor(
    () => evaluate(cdp, `!!document.querySelector('#settingsBtn') && !!document.querySelector('#chatList .chat-item')`),
    "the client after reload",
  );
  await waitFor(
    async () => {
      await evaluate(cdp, `document.querySelector('#settingsBtn')?.click()`);
      return evaluate(cdp, `!!document.querySelector('[data-settings-tab="admin"]')`);
    },
    "the admin tab",
  );
  await evaluate(cdp, `document.querySelector('[data-settings-tab="admin"]').click()`);
  await waitFor(
    () => evaluate(cdp, "document.querySelectorAll('#adminPanel .admin-user').length >= 2"),
    "the member list",
  );
  await waitFor(
    () => evaluate(cdp, "document.querySelectorAll('#auditPanel .audit-row').length >= 1"),
    "the audit trail",
  );
  await sleep(500);
  await shot(cdp, "admin");
  await evaluate(cdp, `document.querySelector("#settingsBtn")?.click()`);
  await sleep(300);
  await evaluate(cdp, `document.querySelector("#drawerClose")?.click()`);
  await sleep(200);
  // The desktop webview at the size a 125% laptop grants it: one page-drawn
// title row, compact rail, conversation list still readable, composer in view.
await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1266, height: 620, deviceScaleFactor: 1, mobile: false });
  await evaluate(cdp, `document.body.classList.add("desktop-shell")`);
  await sleep(350);
  await shot(cdp, "desktop", { width: 1266, height: 620 });
  await evaluate(cdp, `document.body.classList.remove("desktop-shell")`);
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await sleep(400);
  await evaluate(cdp, `document.querySelector("#menuBtn")?.click()`);
  await sleep(500);
  await shot(cdp, "mobile", { width: 390, height: 844, scale: 2, mobile: true });
  await evaluate(cdp, `document.querySelector("#sidebarClose")?.click()`);

} catch (error) {
  console.error("Screenshots failed:", error.message);
  console.error(serverLog.slice(-1500));
  process.exitCode = 1;
} finally {
  cdp?.close();
  browser.kill();
  server.kill();
  await sleep(700);
  for (const dir of [dataDir, piDir, profileDir]) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}
