/**
 * Browser smoke test.
 *
 * Boots a throwaway server, drives real headless Chrome over the DevTools
 * protocol, and fails on any uncaught page error. It then opens the search and
 * workspace drawers and asserts their controls rendered, which catches the
 * class of bug that `node --check` cannot: a renamed element id, a null
 * dereference during bootstrap, or a drawer that throws on open.
 *
 * Chrome is skipped (exit 0 with a notice) when it is not installed, so the
 * suite still runs on a machine without a browser.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { existsSync } from "node:fs";
import WebSocket from "ws";

const CHROME_CANDIDATES = [
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  // Linux boxes that install Chromium from the distro instead of Google Chrome.
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/snap/bin/chromium",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
];

const chrome = CHROME_CANDIDATES.find((path) => existsSync(path));
if (!chrome) {
  console.log("SKIP  Chrome is not installed; browser smoke test not run.");
  process.exit(process.env.NOVA_REQUIRE_BROWSER === "1" ? 1 : 0);
}

const uiBase = { id: "chatcmpl-ui", object: "chat.completion.chunk", created: 0, model: "ui-model" };
const uiProvider = createServer((req, res) => {
  req.on("data", () => {});
  req.on("end", () => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ ...uiBase, choices: [{ index: 0, delta: { role: "assistant", content: "UI feedback fixture." }, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ ...uiBase, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ ...uiBase, choices: [], usage: { prompt_tokens: 3, completion_tokens: 3, total_tokens: 6 } })}\n\n`);
    res.end("data: [DONE]\n\n");
  });
});
await new Promise((resolve) => uiProvider.listen(0, "127.0.0.1", resolve));
const uiProviderPort = uiProvider.address().port;
const uiBaseUrl = `http://127.0.0.1:${uiProviderPort}/v1`;

const root = process.cwd();
const dataDir = mkdtempSync(join(tmpdir(), "nova-ui-"));
const piDir = mkdtempSync(join(tmpdir(), "nova-ui-pi-"));
const profileDir = mkdtempSync(join(tmpdir(), "nova-ui-chrome-"));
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
const password = "{{SECRET_ui9x4t7b}}";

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
    NOVA_ALLOW_PRIVATE_FETCH: "true",
    NOVA_PROVIDER: "openai",
    NOVA_MODEL: "test-model",
    NOVA_BASE_URL: uiBaseUrl,
    NOVA_API_KEY: "test-key",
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
    `--user-data-dir=${profileDir}`,
    `--remote-debugging-port=${debugPort}`,
    "about:blank",
  ],
  { stdio: "ignore" },
);

const results = [];
function check(name, actual, expected) {
  const ok = actual === expected;
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}  (${JSON.stringify(actual)} vs ${JSON.stringify(expected)})`);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(fn, label, attempts = 160) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const value = await fn().catch(() => undefined);
    if (value) return value;
    await sleep(150);
  }
  throw new Error(`timed out waiting for ${label}`);
}

/** Minimal CDP client: one socket, monotonic ids, promise per call. */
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
  const events = [];
  socket.on("message", (raw) => {
    const message = JSON.parse(raw.toString());
    if (message.id && pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) reject(new Error(message.error.message));
      else resolve(message.result);
      return;
    }
    if (message.method) events.push(message);
  });
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      socket.send(JSON.stringify({ id, method, params }));
    });
  return { send, events, close: () => socket.close() };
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

let cdp;
try {
  await waitFor(async () => (await fetch(`${base}/api/health`)).ok, "the server");
  cdp = await connect();
  await cdp.send("Runtime.enable");
  await cdp.send("Log.enable");
  await cdp.send("Page.enable");

  await cdp.send("Page.navigate", { url: base });
  await waitFor(() => evaluate(cdp, "document.readyState === 'complete'"), "the first paint");

  const registered = await evaluate(
    cdp,
    `fetch("/api/auth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify({ username: "uiuser", password: ${JSON.stringify(password)} }),
    }).then(async (response) => ({ status: response.status, body: await response.json() }))`,
  );
  check("the UI can register an account", registered.status, 201);

  const csrf = registered.body?.csrf;
  const configured = await evaluate(
    cdp,
    `fetch("/api/admin/model", {
      method: "PUT",
      headers: { "content-type": "application/json", "x-nova-csrf": ${JSON.stringify(csrf)} },
      credentials: "same-origin",
      body: JSON.stringify({ provider: "openai", model: "test-model", baseUrl: ${JSON.stringify(uiBaseUrl)}, apiKey: "test-key" }),
    }).then(async (response) => ({ status: response.status, body: (await response.text()).slice(0, 300) }))`,
  );
  check("the model can be configured", configured.status, 200);

  const asked = await evaluate(
    cdp,
    `(async () => {
      const list = await fetch("/api/conversations").then((response) => response.json());
      const id = list.conversations?.[0]?.id;
      const response = await fetch("/api/conversations/" + encodeURIComponent(id) + "/ask", {
        method: "POST",
        headers: { "content-type": "application/json", "x-nova-csrf": ${JSON.stringify(csrf)} },
        credentials: "same-origin",
        body: JSON.stringify({ text: "UI feedback fixture", timeoutMs: 30000 }),
      });
      return { status: response.status, id };
    })()`,
  );
  check("the UI fixture gets an answer", asked.status, 200);

  // A reload command returns before navigation starts. Mark the old document,
  // then wait for a document where the mark is gone: that proves the new one is
  // current, instead of the old DOM answering the check first.
  await evaluate(cdp, "window.__novaReload = true");
  await cdp.send("Page.reload", { ignoreCache: true });
  await waitFor(
    () => evaluate(cdp, "!window.__novaReload && document.readyState === 'complete' && !!document.querySelector('.brand h1')"),
    "the reloaded sidebar",
  );

  // Either the app shell or the auth card can be the current document for a
  // few milliseconds after a reload; both carry the same wordmark.
  check(
    "the brand is nova",
    await evaluate(
      cdp,
      "(document.querySelector('.brand h1') || document.querySelector('.auth-brand h1') || {}).textContent",
    ),
    "nova",
  );

  await waitFor(
    () => evaluate(cdp, "!!document.querySelector('.message.assistant .feedback-row')"),
    "the feedback controls",
  );
  const feedback = await evaluate(
    cdp,
    `(async () => {
      const row = document.querySelector(".message.assistant .feedback-row");
      const button = row.querySelector('[data-feedback-value="helpful"]');
      button.click();
      for (let attempt = 0; attempt < 60; attempt += 1) {
        if (button.classList.contains("active")) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      const data = await fetch("/api/feedback").then((response) => response.json());
      return {
        active: button.classList.contains("active"),
        saved: row.querySelector(".feedback-saved")?.textContent || "",
        count: data.items?.length,
        value: data.items?.[0]?.value,
      };
    })()`,
  );
  check("the helpful vote shows as selected", feedback.active, true);
  check("the saved label confirms the vote", feedback.saved, "已记录");
  check("the vote reached the account store", feedback.count, 1);
  check("the stored vote is helpful", feedback.value, "helpful");
  check(
    "every drawer has a nav entry",
    await evaluate(cdp, "document.querySelectorAll('#nav .nav-item').length"),
    10,
  );

  // The gate is a child of #app, so a blur on the container used to smear the
  // sign-in card itself. It must sit on the background layers instead.
  const gateBlur = await evaluate(
    cdp,
    `(() => {
      const app = document.querySelector("#app");
      app.classList.add("locked");
      const card = getComputedStyle(document.querySelector(".auth-card")).filter;
      const sidebar = getComputedStyle(document.querySelector(".sidebar")).filter;
      app.classList.remove("locked");
      return { card, sidebar };
    })()`,
  );
  check("the login card stays sharp", gateBlur.card, "none");
  check("the workspace behind the gate is blurred", gateBlur.sidebar.includes("blur"), true);

  const openedSearch = await evaluate(
    cdp,
    `(async () => {
      // A close transition keeps #drawer visible for a frame or two; opening
      // the next drawer during that window is dropped by design. Wait for the
      // drawer to actually finish closing first.
      await new Promise((resolve) => setTimeout(resolve, 900));
      document.querySelector('[data-drawer="search"]').click();
      for (let attempt = 0; attempt < 40; attempt += 1) {
        if (document.querySelector("#searchQuery")) return true;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return false;
    })()`,
  );
  check("the search drawer opens", openedSearch, true);

  const openedInbox = await evaluate(
    cdp,
    `(async () => {
      document.querySelector('#inboxBtn')?.click();
      for (let attempt = 0; attempt < 40; attempt += 1) {
        if (document.querySelector("#drawer").hidden === false && document.querySelector(".inbox-list")) return true;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return Boolean(document.querySelector(".inbox-list"));
    })()`,
  );
  check("the inbox drawer opens", openedInbox, true);
  const heartbeat = await evaluate(
    cdp,
    `(async () => {
      for (let attempt = 0; attempt < 60; attempt += 1) {
        if (document.querySelector("#beatNow")) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return {
        button: Boolean(document.querySelector("#beatNow")),
        line: document.querySelector(".beat-line")?.textContent?.includes("心跳") ?? false,
      };
    })()`,
  );
  check("the inbox shows the heartbeat state", heartbeat.line, true);
  check("the inbox can run a check now", heartbeat.button, true);
  await evaluate(
    cdp,
    `(async () => {
      document.querySelector('#drawerClose')?.click();
      for (let attempt = 0; attempt < 40; attempt += 1) {
        if (document.querySelector("#drawer").hidden) return true;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return false;
    })()`,
  );
  await evaluate(
    cdp,
    `(async () => {
      document.querySelector('#drawerClose')?.click();
      for (let attempt = 0; attempt < 40; attempt += 1) {
        if (document.querySelector("#drawer").hidden) return true;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return false;
    })()`,
  );

  const openedWorkspace = await evaluate(
    cdp,
    `(() => {
      document.querySelector('[data-drawer="workspace"]').click();
      return Boolean(document.querySelector("#wsNewName"));
    })()`,
  );
  check("the workspace drawer opens", openedWorkspace, true);

  const wrote = await evaluate(
    cdp,
    `(async () => {
      const input = document.querySelector("#wsNewName");
      input.value = "smoke.md";
      document.querySelector("#wsNewFile").click();
      await new Promise((resolve) => setTimeout(resolve, 700));
      const area = document.querySelector("#wsFileText");
      if (!area) return "no editor";
      area.value = "# from the browser\\n";
      document.querySelector("#wsFileSave").click();
      await new Promise((resolve) => setTimeout(resolve, 700));
      return document.querySelector(".ws-row")?.textContent?.includes("smoke.md") ? "saved" : "missing";
    })()`,
  );
  check("a file can be created and saved in the drawer", wrote, "saved");

  const searched = await evaluate(
    cdp,
    `(async () => {
      const input = document.querySelector("#wsSearchQuery");
      input.value = "browser";
      document.querySelector("#wsSearchRun").click();
      await new Promise((resolve) => setTimeout(resolve, 700));
      return document.querySelectorAll(".ws-match").length;
    })()`,
  );
  check("a workspace search lists its matches", searched, 1);

  const previewed = await evaluate(
    cdp,
    `(async () => {
      document.querySelector("#wsFileClose").click();
      await new Promise((resolve) => setTimeout(resolve, 150));
      document.querySelector('[data-ws-open="smoke.md"]').click();
      await new Promise((resolve) => setTimeout(resolve, 500));
      const preview = document.querySelector(".ws-preview");
      return preview ? preview.querySelector("h1")?.textContent || "" : "no preview";
    })()`,
  );
  check("markdown opens as a rendered preview", previewed, "from the browser");

  const downloadLink = await evaluate(
    cdp,
    `(() => {
      const link = document.querySelector('.ws-row a[href^="/api/workspace/download?"]');
      return link ? decodeURIComponent(link.getAttribute("href").split("path=")[1] || "") : "";
    })()`,
  );
  check("a workspace row offers a download link", downloadLink, "smoke.md");

  const renamed = await evaluate(
    cdp,
    `(async () => {
      window.prompt = () => "renamed.md";
      document.querySelector('[data-ws-rename="smoke.md"]').click();
      await new Promise((resolve) => setTimeout(resolve, 700));
      return document.querySelector(".ws-name")?.textContent || "";
    })()`,
  );
  check("a file can be renamed in the drawer", renamed, "renamed.md");

  const deleted = await evaluate(
    cdp,
    `(async () => {
      window.confirm = () => true;
      document.querySelector('[data-ws-delete="renamed.md"]').click();
      await new Promise((resolve) => setTimeout(resolve, 700));
      return document.querySelectorAll(".ws-row").length;
    })()`,
  );
  check("a file can be deleted in the drawer", deleted, 0);

  const dropped = await evaluate(
    cdp,
    `(async () => {
      const file = new File(["drop proof"], "drop.txt", { type: "text/plain" });
      const data = new DataTransfer();
      data.items.add(file);
      const box = document.querySelector("#composerBox");
      box.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: data }));
      await new Promise((resolve) => setTimeout(resolve, 900));
      const value = document.querySelector("#input").value;
      const match = value.match(/@(uploads\\/[^\\s]+)/);
      const path = match ? match[1] : "";
      const body = path
        ? await fetch("/api/workspace/file?path=" + encodeURIComponent(path))
            .then((response) => response.json())
            .catch(() => null)
        : null;
      return { path, text: body?.text || "" };
    })()`,
  );
  check("a dropped file lands under uploads/", dropped.path.startsWith("uploads/"), true);
  check("a dropped file uploads and is referenced", dropped.text, "drop proof");

  const canvasUi = await evaluate(
    cdp,
    `(async () => {
      const csrf = await fetch("/api/auth/me")
        .then((response) => response.json())
        .then((body) => body.csrf || "");
      const wrote = await fetch("/api/workspace/file", {
        method: "PUT",
        headers: { "content-type": "application/json", "x-nova-csrf": csrf },
        credentials: "same-origin",
        body: JSON.stringify({
          path: "canvases/demo.html",
          text: "<!doctype html><html><head><title>Demo Canvas</title></head><body><h1>Canvas</h1></body></html>",
        }),
      });
      document.querySelector("#drawerClose")?.click();
      await new Promise((resolve) => setTimeout(resolve, 250));
      document.querySelector('[data-drawer="canvases"]').click();
      for (let attempt = 0; attempt < 60; attempt += 1) {
        if (document.querySelector(".canvas-card")) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      const card = document.querySelector(".canvas-card");
      const title = card?.querySelector(".canvas-card-title")?.textContent || "";
      card?.click();
      await new Promise((resolve) => setTimeout(resolve, 250));
      const frame = document.querySelector("#canvasFrame");
      const result = {
        wrote: wrote.ok,
        title,
        viewer: document.querySelector("#canvasViewer")?.hidden === false,
        src: frame?.getAttribute("src") || "",
        sandbox: frame?.getAttribute("sandbox") || "",
        openTab: document.querySelector("#canvasOpenTab")?.getAttribute("href") || "",
      };
      document.querySelector("#canvasClose")?.click();
      document.querySelector("#drawerClose")?.click();
      return result;
    })()`,
  );
  check("a canvas appears in the canvas drawer", canvasUi.title, "Demo Canvas");
  check("a canvas opens in the sandboxed viewer", canvasUi.viewer, true);
  check("the canvas frame uses the preview route", canvasUi.src, "/api/canvases/preview?id=demo");
  check("the canvas frame cannot share the app origin", canvasUi.sandbox, "allow-scripts");
  check("the canvas can open in its own tab", canvasUi.openTab, "/api/canvases/preview?id=demo");

  const botSwitched = await evaluate(
    cdp,
    `(async () => {
      // The CSRF cookie is HttpOnly by design, so ask the session endpoint for
      // a token instead of reading document.cookie.
      const csrf = await fetch("/api/auth/me")
        .then((response) => response.json())
        .then((body) => body.csrf || "");
      const created = await fetch("/api/bots", {
        method: "POST",
        headers: { "content-type": "application/json", "x-nova-csrf": csrf },
        credentials: "same-origin",
        body: JSON.stringify({
          name: "Sable",
          description: "A test editor",
          identity: "You are Sable.",
          color: "#7c3aed",
        }),
      }).then((response) => response.json());
      const id = created.bot?.id;
      if (!id) return { created: false };
      const second = await fetch("/api/bots", {
        method: "POST",
        headers: { "content-type": "application/json", "x-nova-csrf": csrf },
        credentials: "same-origin",
        body: JSON.stringify({ name: "Atlas", description: "An ops bot", color: "#0f766e" }),
      }).then((response) => response.json());
      const group = await fetch("/api/groups", {
        method: "POST",
        headers: { "content-type": "application/json", "x-nova-csrf": csrf },
        credentials: "same-origin",
        body: JSON.stringify({ name: "Desk", botIds: [id, second.bot?.id], defaultBotId: id }),
      }).then((response) => response.json());
      const boot = await fetch("/api/bootstrap").then((response) => response.json());
      const conversation = boot.conversations.find((entry) => !entry.archived);
      const bound = await fetch("/api/conversations/" + encodeURIComponent(conversation.id) + "/group", {
        method: "PUT",
        headers: { "content-type": "application/json", "x-nova-csrf": csrf },
        credentials: "same-origin",
        body: JSON.stringify({ groupId: group.group?.id }),
      }).then((response) => response.json());
      return { created: true, name: bound.bot?.name || "", group: bound.group?.name || "" };
    })()`,
  );
  check("a bot can be created and bound", botSwitched.created && botSwitched.name, "Sable");
  check("a group binds every member", botSwitched.group, "Desk");

  await cdp.send("Page.reload", { ignoreCache: true });
  await waitFor(
    () => evaluate(cdp, "document.querySelector('#botSwitchLabel')?.textContent === 'Desk'"),
    "the reloaded bot state",
  );

  const groupScopedMemory = await evaluate(
    cdp,
    `(async () => {
      document.querySelector('[data-drawer="memory"]').click();
      await new Promise((resolve) => setTimeout(resolve, 500));
      const text = document.querySelector("#memoryText");
      if (!text) return { scope: "", groupId: "" };
      text.value = "Group scoped proof";
      text.dispatchEvent(new Event("input", { bubbles: true }));
      document.querySelector("#memoryScope").value = "group";
      document.querySelector("#addMemory").click();
      await new Promise((resolve) => setTimeout(resolve, 700));
      const body = await fetch("/api/memory").then((response) => response.json());
      const item = (body.items || []).find((entry) => entry.text === "Group scoped proof");
      return { scope: item?.scope || "", groupId: item?.groupId || "" };
    })()`,
  );
  check("the memory drawer writes the active group scope", groupScopedMemory.scope, "group");

  const rail = await evaluate(
    cdp,
    `(() => ({
      rows: document.querySelectorAll("#botList .bot-row").length,
      label: document.querySelector("#botSwitchLabel")?.textContent || "",
      menuRows: document.querySelectorAll("#botSwitchList .bot-switch-row").length,
      faces: document.querySelectorAll("#botList .bot-avatar.face svg").length,
      groupFaces: document.querySelectorAll("#botList .group-stack-tile svg").length,
    }))()`,
  );
  check("the bot rail lists the group and its bots", rail.rows, 4);
  check("the topbar shows the group", rail.label, "Desk");
  check("the switcher lists the group, the default and both bots", rail.menuRows, 4);
  const picker = await evaluate(
    cdp,
    `(async () => {
      document.querySelector("#newChat")?.click();
      for (let attempt = 0; attempt < 40; attempt += 1) {
        if (document.querySelector("#botPickerModal")) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      const modal = document.querySelector("#botPickerModal");
      const labels = modal ? [...modal.querySelectorAll(".bot-switch-row strong")].map((node) => node.textContent || "") : [];
      modal?.close();
      return labels;
    })()`,
  );
  check("the new-chat picker offers the default bot", picker.some((label) => label === "nova" || label.includes("默认")), true);
  check("bot rows render real SVG faces", rail.faces >= 3, true);
  check("the group row stacks member faces", rail.groupFaces >= 1, true);
  const groupEditorBots = await evaluate(
    cdp,
    `(async () => {
      document.querySelector("#botManage")?.click();
      for (let attempt = 0; attempt < 40; attempt += 1) {
        if (document.querySelector("#groupNew")) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      document.querySelector("#groupNew")?.click();
      for (let attempt = 0; attempt < 40; attempt += 1) {
        if (document.querySelector("#groupEditor")) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      const ids = [...document.querySelectorAll("#groupEditor [data-group-member]")].map((input) => input.getAttribute("data-group-member"));
      document.querySelector("#groupCancel")?.click();
      document.querySelector("#drawerClose")?.click();
      return ids;
    })()`,
  );
  check("the group editor hides the implicit default bot", groupEditorBots.includes("default"), false);
  const groupUi = await evaluate(
    cdp,
    `(() => ({
      groupRow: document.querySelectorAll("#botList .group-row").length,
      chips: document.querySelectorAll("#composerMembers .member-chip").length,
      speaking: document.querySelectorAll("#composerMembers .member-chip.speaking").length,
      chatAgent: document.querySelectorAll("#chatList .chat-item .chat-agent.group").length,
      switchWidth: Math.round(document.querySelector("#botSwitchAvatar").getBoundingClientRect().width),
      switchClear: document.querySelector("#botSwitchAvatar").getBoundingClientRect().right
        <= document.querySelector("#botSwitchLabel").getBoundingClientRect().left,
    }))()`,
  );
  check("the rail shows the group", groupUi.groupRow, 1);
  check("the composer lists both members as chips", groupUi.chips, 2);
  check("the current speaker is marked", groupUi.speaking, 1);
  check("each conversation row shows its speaker", groupUi.chatAgent, 1);
  check("the group switch avatar fits both stacked tiles", groupUi.switchWidth >= 34, true);
  check("the group switch label clears the stacked tiles", groupUi.switchClear, true);
  const sidebarOrder = await evaluate(
    cdp,
    `(() => {
      const rail = document.querySelector("#botRail")?.getBoundingClientRect().top ?? 0;
      const list = document.querySelector("#chatList")?.getBoundingClientRect().top ?? 0;
      const nav = document.querySelector("#nav")?.getBoundingClientRect().top ?? 0;
      return {
        chatsAboveNav: list > rail && list < nav,
        navColumns: getComputedStyle(document.querySelector("#nav")).gridTemplateColumns.split(" ").length,
        navItems: document.querySelectorAll("#nav .nav-item:not([hidden])").length,
        chatVisible: list < window.innerHeight,
        archiveBorder: getComputedStyle(document.querySelector("#archivedToggle")).borderTopWidth,
      };
    })()`,
  );
  check("conversations sit above the nav", sidebarOrder.chatsAboveNav, true);
  check("conversations are visible without scrolling", sidebarOrder.chatVisible, true);
  check("the nav is a compact icon grid", sidebarOrder.navColumns, 3);
  check("the nav keeps every drawer", sidebarOrder.navItems, 9);
  check("the archive control is a quiet row, not a boxed input", sidebarOrder.archiveBorder, "0px");
  const desktopChrome = await evaluate(
    cdp,
    `(() => {
      document.body.classList.add("desktop-shell");
      const bar = getComputedStyle(document.querySelector("#appTitlebar")).display;
      const brand = getComputedStyle(document.querySelector(".sidebar .brand")).display;
      const controls = document.querySelector(".app-titlebar-controls");
      const buttons = [...document.querySelectorAll(".app-window-btn")];
      const result = {
        bar,
        brand,
        buttons: buttons.map((button) => button.id),
        controlsDrag: controls && getComputedStyle(controls).getPropertyValue("-webkit-app-region").trim(),
        barHeight: getComputedStyle(document.querySelector("#appTitlebar")).height,
      };
      document.body.classList.remove("desktop-shell");
      return result;
    })()`,
  );
  check("the desktop shell draws a titlebar", desktopChrome.bar, "flex");
  check("the desktop shell hides the sidebar brand", desktopChrome.brand, "none");
  check("the desktop titlebar carries the window controls", desktopChrome.buttons.join(","), "winMin,winMax,winClose");
  check("the window controls opt out of the drag region", desktopChrome.controlsDrag, "no-drag");
  check("the desktop titlebar is one 44px row", desktopChrome.barHeight, "44px");
  // The page controls are only safe when the native caption buttons are gone;
  // otherwise two sets of minimize/maximize/close would stack.
  const desktopMain = readFileSync(join(root, "desktop", "main.go"), "utf8");
  check("the desktop hides the native caption buttons", /HideWindowButtons:\s*true/.test(desktopMain), true);
  // A high-DPI laptop can give the window only ~620 CSS px of height. The
  // fixed chrome must shrink so the conversation list is not a scrollbar.
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1266, height: 620, deviceScaleFactor: 1, mobile: false });
  await sleep(250);
  const shortDesktop = await evaluate(
    cdp,
    `(() => {
      document.body.classList.add("desktop-shell");
      const chat = Math.round(document.querySelector("#chatList").getBoundingClientRect().height);
      const footer = document.querySelector(".sidebar-footer").getBoundingClientRect();
      const composer = document.querySelector(".composer").getBoundingClientRect();
      const nav = document.querySelector("#nav").getBoundingClientRect();
      const botRow = document.querySelector(".bot-row").getBoundingClientRect();
      const result = {
        chat,
        botRow: Math.round(botRow.height),
        navFits: nav.bottom <= innerHeight + 1,
        footerFits: footer.bottom <= innerHeight + 1,
        composerFits: composer.bottom <= innerHeight + 1,
      };
      document.body.classList.remove("desktop-shell");
      return result;
    })()`,
  );
  check("a short desktop keeps a readable conversation list", shortDesktop.chat >= 64, true);
  check("a short desktop hides the retired bot rail", shortDesktop.botRow, 0);
  check("a short desktop keeps the nav and footer on screen", shortDesktop.navFits && shortDesktop.footerFits, true);
  check("a short desktop keeps the composer on screen", shortDesktop.composerFits, true);
  await cdp.send("Emulation.clearDeviceMetricsOverride");
  await sleep(250);
  // Rebinding the speaker through the rail must update the sidebar row in the
  // same interaction, not only after a reload: that row is the product's
  // answer to "who will reply".
  const reboundRow = await evaluate(
    cdp,
    `(async () => {
      const sableRow = [...document.querySelectorAll("#botList .bot-row")].find((row) => row.textContent.includes("Sable"));
      sableRow?.click();
      await new Promise((resolve) => setTimeout(resolve, 500));
      const row = document.querySelector("#chatList .chat-item.active, #chatList .chat-item");
      return {
        group: row?.querySelector(".chat-agent.group") !== null,
        glyph: row?.querySelector(".chat-agent")?.getAttribute("data-face") || "",
        rail: document.querySelector("#botSwitchLabel")?.textContent || "",
      };
    })()`,
  );
  check("a rebound chat leaves the group", reboundRow.group, false);
  check("the rebound row carries a face", Boolean(reboundRow.glyph), true);
  // Rebinding persists on the server, so the rest of the run has to walk back
  // to the group before it asserts on group-only UI such as the mention chips.
  await evaluate(
    cdp,
    `(async () => {
      document.querySelector("#botList [data-group-id]")?.click();
      await new Promise((resolve) => setTimeout(resolve, 500));
      return true;
    })()`,
  );
  // The sidebar becomes a 300px drawer on phones; the 3-column grid and the
  // labels must still fit without clipping at 360px.
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 360, height: 720, deviceScaleFactor: 1, mobile: true });
  await sleep(300);
  await evaluate(cdp, "document.querySelector('#menuBtn')?.click()");
  await sleep(450);
  const narrow = await evaluate(
    cdp,
    `(() => {
      const nav = document.querySelector('#nav');
      const items = [...nav.querySelectorAll('.nav-item:not([hidden])')];
      const overflow = items.filter((item) => item.scrollWidth > item.clientWidth + 1);
      const rect = nav.getBoundingClientRect();
      return {
        sidebarOpen: document.querySelector('.app').classList.contains('sidebar-open'),
        columns: getComputedStyle(nav).gridTemplateColumns.split(' ').length,
        overflowing: overflow.length,
        navFits: rect.right <= window.innerWidth + 1 && rect.width > 0,
        chatVisible: document.querySelector('#chatList').getBoundingClientRect().top < window.innerHeight,
      };
    })()`,
  );
  check("the phone drawer opens", narrow.sidebarOpen, true);
  check("the phone nav stays a 3-column grid", narrow.columns, 3);
  check("no phone nav label overflows", narrow.overflowing, 0);
  check("the phone nav fits the drawer", narrow.navFits, true);
  check("the phone shows the conversation list", narrow.chatVisible, true);
  // The model panel must offer presets: the common case is one key, and a
  // hand-typed provider plus base URL is where a self-hoster gets it wrong.
  await evaluate(cdp, "document.querySelector('#settingsBtn')?.click()");
  const modelPresets = await evaluate(
    cdp,
    `(async () => {
      for (let attempt = 0; attempt < 60; attempt += 1) {
        if (document.querySelector("#modelPreset")) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      const select = document.querySelector("#modelPreset");
      if (!select) return { options: 0, filled: false, local: false };
      const options = select.querySelectorAll("option").length;
      select.value = "openai";
      select.dispatchEvent(new Event("change", { bubbles: true }));
      const filled =
        document.querySelector("#modelProvider")?.value === "openai" &&
        (document.querySelector("#modelBaseUrl")?.value || "").includes("api.openai.com");
      // A local runtime preset must fill a loopback base URL: that is the whole
      // point of listing it, and an offline install depends on it.
      let local = false;
      if (select.querySelector('option[value="ollama"]')) {
        select.value = "ollama";
        select.dispatchEvent(new Event("change", { bubbles: true }));
        local =
          document.querySelector("#modelProvider")?.value === "ollama" &&
          (document.querySelector("#modelBaseUrl")?.value || "").includes("127.0.0.1");
      }
      // A plain OpenAI-compatible endpoint must remain first-class: no Magpie.
      let generic = false;
      if (select.querySelector('option[value="openai-compatible"]')) {
        select.value = "openai-compatible";
        select.dispatchEvent(new Event("change", { bubbles: true }));
        generic =
          document.querySelector("#modelProvider")?.value === "openai" &&
          document.querySelector("#modelWire")?.value === "openai" &&
          (document.querySelector("#modelBaseUrl")?.value || "") === "";
      }
      for (let attempt = 0; attempt < 60; attempt += 1) {
        if (document.querySelector("#runtimeDataDir")) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      for (let attempt = 0; attempt < 60; attempt += 1) {
        if (document.querySelector("#memoryVectors")) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return {
        options,
        filled,
        local,
        generic,
        wire: document.querySelector("#modelWire") !== null,
        runtime: Boolean(document.querySelector("#runtimeDataDir") && document.querySelector("#runtimeWorkspaceDir")),
        memory: Boolean(document.querySelector("#memoryVectors") && document.querySelector("#memoryRanking") && document.querySelector("#memoryRerank")),
      };
    })()`,
  );
  // A preset count is a moving target as providers are added; what matters is
  // that there is a real list and that picking one actually fills the form.
  check("the model panel offers provider presets", modelPresets.options >= 7, true);
  check("a preset fills the provider and base URL", modelPresets.filled, true);
  check("a local runtime preset fills a loopback URL", modelPresets.local, true);
  check("a generic OpenAI-compatible preset fills the wire", modelPresets.generic, true);
  check("the model panel offers a wire-protocol picker", modelPresets.wire, true);
  check("the runtime data directory and workspace are editable", modelPresets.runtime, true);
  check("the memory mode panel is editable", modelPresets.memory, true);
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1120, height: 720, deviceScaleFactor: 1, mobile: false });
  await sleep(250);

  const creator = await evaluate(
    cdp,
    `(async () => {
      document.querySelector("#botManage")?.click();
      for (let attempt = 0; attempt < 40; attempt += 1) {
        if (document.querySelector("#botNew")) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      document.querySelector("#botNew")?.click();
      await new Promise((resolve) => setTimeout(resolve, 120));
      return {
        title: document.querySelector("#botEditor .section-title")?.textContent?.trim() || "",
        glyphs: document.querySelectorAll("[data-bot-shape]").length,
        swatches: document.querySelectorAll("[data-bot-swatch]").length,
        save: document.querySelector("#botSave")?.textContent?.trim() || "",
        delegate: document.querySelector("#botDelegate") !== null,
      };
    })()`,
  );
  check("the create panel is not an edit panel", creator.title, "新建 Bot");
  check("the create panel offers a face grid", creator.glyphs, 20);
  check("the create panel offers a colour strip", creator.swatches, 14);
  check("the creator offers a delegation toggle", creator.delegate, true);
  check("creating a bot starts the conversation", creator.save, "创建并开始对话");
  await evaluate(
    cdp,
    `(async () => {
      document.querySelector("#botCancel")?.click();
      await new Promise((resolve) => setTimeout(resolve, 100));
      document.querySelector("#drawerClose")?.click();
      return true;
    })()`,
  );
  const mention = await evaluate(
    cdp,
    `(async () => {
      const chips = [...document.querySelectorAll("#composerMembers .member-chip")];
      const atlas = chips.find((chip) => chip.textContent.includes("Atlas"));
      atlas.click();
      await new Promise((resolve) => setTimeout(resolve, 120));
      return document.querySelector("#input").value;
    })()`,
  );
  check("a chip inserts the mention", mention, "@Atlas ");
  await evaluate(
    cdp,
    `(async () => {
      document.querySelector('#drawerClose')?.click();
      await new Promise((resolve) => setTimeout(resolve, 900));
      document.querySelector('[data-drawer="channels"]').click();
      for (let attempt = 0; attempt < 40; attempt += 1) {
        if (document.querySelector("[data-channel-probe]")) return true;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return false;
    })()`,
  );
  const channelUi = await evaluate(
    cdp,
    `(() => ({
      channelRows: document.querySelectorAll("[data-channel-open]").length,
      docs: document.querySelectorAll(".channel-docs").length,
      probeButtons: document.querySelectorAll("[data-channel-probe]").length,
      singleUser: (document.body.innerText || "").includes("单用户模式"),
    }))()`,
  );
  check("every channel has a row", channelUi.channelRows, 7);
  check("a channel row stays collapsed until picked", channelUi.probeButtons, 0);
  const channelExpanded = await evaluate(
    cdp,
    `(async () => {
      document.querySelector('[data-channel-open]').click();
      for (let attempt = 0; attempt < 40; attempt += 1) {
        if (document.querySelector("[data-channel-probe]")) return true;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return false;
    })()`,
  );
  check("picking a channel opens its connect form", channelExpanded, true);
  const expanded = await evaluate(
    cdp,
    `(() => ({
      probeButtons: document.querySelectorAll("[data-channel-probe]").length,
      docs: document.querySelectorAll(".channel-docs").length,
      agentOptions: document.querySelectorAll("[data-channel-agent] option").length,
    }))()`,
  );
  check("the open channel has a connect button", expanded.probeButtons, 1);
  check("the open channel links to its credential docs", expanded.docs, 1);
  check("the open channel can pick a bot or group", expanded.agentOptions, 4);
  check("the old single-user copy is gone", channelUi.singleUser, false);
  await evaluate(
    cdp,
    `(async () => {
      document.querySelector('#drawerClose')?.click();
      for (let attempt = 0; attempt < 40; attempt += 1) {
        if (document.querySelector("#drawer").hidden) return true;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return false;
    })()`,
  );

  const admin = await evaluate(
    cdp,
    `(async () => {
      document.querySelector('#settingsBtn').click();
      for (let attempt = 0; attempt < 60; attempt += 1) {
        if (document.querySelector(".admin-user")) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      await new Promise((resolve) => setTimeout(resolve, 900));
      const user = document.querySelector(".admin-user")?.textContent || "";
      const audit = document.querySelector(".audit-row")?.textContent || "";
      // A member row once reused .kv, whose single-line rules clipped the meta
      // line. Assert the second line is actually laid out inside its row.
      const row = document.querySelector(".admin-user");
      const meta = row?.querySelector(".admin-meta");
      const fits =
        !!row &&
        !!meta &&
        meta.getBoundingClientRect().bottom <= row.getBoundingClientRect().bottom + 1 &&
        row.scrollWidth <= row.clientWidth + 1;
      return {
        member: /上次登录|尚未登录/.test(user) && /会话/.test(user) && /创建于/.test(user),
        audit: audit.includes("登录") || audit.includes("会话") || audit.includes("模型"),
        fits,
      };
    })()`,
  );
  check("the member list shows presence and age", admin.member, true);
  check("the audit trail uses readable labels", admin.audit, true);
  check("a member row does not clip its meta line", admin.fits, true);

  const pageErrors = cdp.events.filter(
    (event) =>
      event.method === "Runtime.exceptionThrown" ||
      (event.method === "Log.entryAdded" &&
        event.params?.entry?.level === "error" &&
        // Signed-out pages probe /api/auth/me and get a 401 by design.
        !(event.params.entry.source === "network" && event.params.entry.url?.endsWith("/api/auth/me"))),
  );
  check("no uncaught page errors", pageErrors.length, 0);
  for (const error of pageErrors) {
    console.log("  page error:", JSON.stringify(error.params).slice(0, 400));
  }
} catch (error) {
  console.error("UI test failed:", error.message);
  if (cdp) {
    const diagnosis = await evaluate(
      cdp,
      `(async () => ({
        url: location.href,
        text: (document.body?.innerText || "").slice(0, 600),
        bootstrap: await fetch("/api/bootstrap").then(async (response) => ({
          status: response.status,
          body: (await response.text()).slice(0, 400),
        })).catch((error) => ({ status: 0, body: String(error) })),
      }))()`,
    ).catch((failure) => ({ error: String(failure) }));
    console.error("page state:", JSON.stringify(diagnosis).slice(0, 1200));
  }
  console.error(serverLog.slice(-1500));
  process.exitCode = 1;
} finally {
  cdp?.close();
  browser.kill();
  server.kill();
  uiProvider.close();
  await sleep(700);
  for (const dir of [dataDir, piDir, profileDir]) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch (error) {
      // Chrome can still hold a handle on its profile a moment after kill. A
      // leftover temp directory is not a test failure; the checks above are.
      console.log(`cleanup skipped for ${dir}: ${error.code || error.message}`);
    }
  }
  const failed = results.filter((result) => !result.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  if (failed.length > 0) {
    console.log(`failed: ${failed.map((result) => result.name).join(", ")}`);
    process.exitCode = 1;
  }
}
