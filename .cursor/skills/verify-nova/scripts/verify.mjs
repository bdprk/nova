#!/usr/bin/env node
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const PORT = Number(process.env.NOVA_VERIFY_PORT ?? 14317);
const BASE = `http://127.0.0.1:${PORT}`;
const EVIDENCE_DIR = resolve(process.cwd(), ".nova-verify-evidence");
const EVIDENCE_FILE = join(EVIDENCE_DIR, "latest.json");

function extractCookie(setCookieHeaders, name) {
  for (const raw of setCookieHeaders) {
    const match = raw.match(new RegExp(`^${name}=([^;]+)`));
    if (match) return match[1];
  }
  return undefined;
}

async function waitForHealth(timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE}/api/health`);
      if (res.ok) {
        return { status: res.status, body: await res.json() };
      }
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`Timed out waiting for ${BASE}/api/health`);
}

async function registerUser(username, password, displayName) {
  const res = await fetch(`${BASE}/api/auth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username, password, displayName }),
  });
  const setCookies = res.headers.getSetCookie?.() ?? [];
  const session = extractCookie(setCookies, "nova_session");
  const body = await res.json();
  const csrf = body?.csrf ?? extractCookie(setCookies, "nova_csrf");
  return { status: res.status, body, session, csrf };
}

function checkLocalGuard(scratchDir, host) {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, ["--import", "tsx", "src/server.ts"], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        NOVA_HOST: host,
        NOVA_PORT: String(PORT + 1),
        NOVA_DATA_DIR: join(scratchDir, `guard-data-${host.replace(/[^a-z0-9]/gi, "_")}`),
        NOVA_WORKSPACE: join(scratchDir, `guard-ws-${host.replace(/[^a-z0-9]/gi, "_")}`),
        NOVA_SANDBOX: "local",
        NOVA_ALLOW_LOCAL: "",
        NOVA_CHANNELS_AUTOSTART: "false",
        NOVA_HEARTBEAT_ENABLED: "false",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (d) => (stderr += d.toString()));
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      resolvePromise({ exitedNonZero: false, stderr: "timed out (unexpectedly stayed alive)" });
    }, 10_000);
    child.on("exit", (code) => {
      clearTimeout(timer);
      resolvePromise({
        exitedNonZero: code !== 0,
        exitCode: code,
        matchedMessage: /Refusing to start with NOVA_SANDBOX=local/.test(stderr),
        stderr: stderr.slice(0, 600),
      });
    });
  });
}

async function main() {
  const scratchDir = mkdtempSync(join(tmpdir(), "nova-verify-"));
  const dataDir = join(scratchDir, "data");
  const workspaceDir = join(scratchDir, "workspace");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(workspaceDir, { recursive: true });

  const server = spawn(process.execPath, ["--import", "tsx", "src/server.ts"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      NOVA_HOST: "127.0.0.1",
      NOVA_PORT: String(PORT),
      NOVA_DATA_DIR: dataDir,
      NOVA_WORKSPACE: workspaceDir,
      NOVA_PROVIDER: "openai",
      NOVA_MODEL: "gpt-4o-mini",
      NOVA_API_KEY: "sk-verify-dummy",
      NOVA_SANDBOX: "none",
      NOVA_ALLOW_PRIVATE_FETCH: "false",
      NOVA_CHANNELS_AUTOSTART: "false",
      NOVA_HEARTBEAT_ENABLED: "false",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  let serverLogs = "";
  server.stdout.on("data", (d) => (serverLogs += d.toString()));
  server.stderr.on("data", (d) => (serverLogs += d.toString()));

  const evidence = {
    timestamp: new Date().toISOString(),
    nodeVersion: process.version,
    platform: process.platform,
    checks: {},
    passed: false,
  };

  try {
    // 1. Doctor / Health
    const health = await waitForHealth();
    evidence.checks.health = health;
    if (!health.body?.ok) throw new Error("Health check did not return ok: true");

    // 1b. Web UI static asset integrity (every local script/stylesheet in index.html must return 200)
    const indexRes = await fetch(`${BASE}/`);
    const indexHtml = await indexRes.text();
    const assetMatches = [...indexHtml.matchAll(/(?:src|href)="(\/[^"]+\.(?:js|css))"/g)].map((m) => m[1]);
    const assetResults = {};
    for (const assetPath of new Set(assetMatches)) {
      const aRes = await fetch(`${BASE}${assetPath}`);
      assetResults[assetPath] = aRes.status;
      if (aRes.status !== 200) {
        throw new Error(`Static asset ${assetPath} referenced by index.html returned HTTP ${aRes.status}`);
      }
    }
    evidence.checks.webAssets = assetResults;

    // 1c. Verify all critical DOM hooks used by ux-enhancements.js actually exist in index.html
    const requiredDomIds = ["newChat", "input", "settingsBtn", "themeToggle", "inboxBtn", "botManage", "chatSearch", "toasts"];
    const missingDomIds = requiredDomIds.filter((id) => !indexHtml.includes(`id="${id}"`));
    evidence.checks.uxDomHooks = { required: requiredDomIds.length, missing: missingDomIds };
    if (missingDomIds.length > 0) {
      throw new Error(`Missing required DOM IDs in index.html: ${missingDomIds.join(", ")}`);
    }

    // 2. Register admin & member
    const admin = await registerUser("verifyadmin", "VerifyPass123!", "Admin");
    const member = await registerUser("verifymember", "VerifyPass123!", "Member");
    evidence.checks.registerAdmin = { status: admin.status, role: admin.body?.user?.role };
    evidence.checks.registerMember = { status: member.status, role: member.body?.user?.role };
    if (admin.status !== 201 || admin.body?.user?.role !== "admin") {
      throw new Error(`Expected admin registration 201/admin, got ${admin.status}/${admin.body?.user?.role}`);
    }
    if (member.status !== 201 || member.body?.user?.role !== "member") {
      throw new Error(`Expected member registration 201/member, got ${member.status}/${member.body?.user?.role}`);
    }

    // 3. P0: Non-admin calling /api/admin/model/test must get 403
    const memberModelTest = await fetch(`${BASE}/api/admin/model/test`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: `nova_session=${member.session}; nova_csrf=${member.csrf}`,
        "x-nova-csrf": member.csrf ?? "",
      },
      body: JSON.stringify({ provider: "openai", model: "gpt-4o-mini", baseUrl: "https://api.openai.com/v1", apiKey: "sk-test" }),
    });
    evidence.checks.memberModelTest = { status: memberModelTest.status, body: await memberModelTest.json() };
    if (memberModelTest.status !== 403 || /csrf/i.test(String(evidence.checks.memberModelTest.body?.error ?? ""))) {
      throw new Error(`Expected 403 admin-only for non-admin model test, got ${memberModelTest.status} (${JSON.stringify(evidence.checks.memberModelTest.body)})`);
    }

    // 4. P0: Admin calling /api/admin/model/test with metadata IP must get 400 (SSRF blocked)
    const ssrfModelTest = await fetch(`${BASE}/api/admin/model/test`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: `nova_session=${admin.session}; nova_csrf=${admin.csrf}`,
        "x-nova-csrf": admin.csrf ?? "",
      },
      body: JSON.stringify({
        provider: "openai",
        model: "gpt-4o-mini",
        baseUrl: "http://169.254.169.254/latest/meta-data/",
        apiKey: "sk-test",
      }),
    });
    evidence.checks.ssrfModelTest = { status: ssrfModelTest.status, body: await ssrfModelTest.json() };
    if (ssrfModelTest.status !== 400) {
      throw new Error(`Expected 400 for SSRF metadata baseUrl, got ${ssrfModelTest.status}`);
    }

    // 5. P0: Non-admin PUT /api/admin/model with custom baseUrl must get 403
    const memberModelWrite = await fetch(`${BASE}/api/admin/model`, {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        cookie: `nova_session=${member.session}; nova_csrf=${member.csrf}`,
        "x-nova-csrf": member.csrf ?? "",
      },
      body: JSON.stringify({
        provider: "openai",
        model: "gpt-4o-mini",
        baseUrl: "http://169.254.169.254/latest/meta-data/",
        apiKey: "sk-test",
      }),
    });
    evidence.checks.memberModelWrite = { status: memberModelWrite.status, body: await memberModelWrite.json() };
    if (memberModelWrite.status !== 403) {
      throw new Error(`Expected 403 for non-admin custom baseUrl write, got ${memberModelWrite.status}`);
    }

    // 6. P0: Admin PUT /api/admin/model with metadata IP must get 400 (SSRF blocked)
    const adminModelWriteSsrf = await fetch(`${BASE}/api/admin/model`, {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        cookie: `nova_session=${admin.session}; nova_csrf=${admin.csrf}`,
        "x-nova-csrf": admin.csrf ?? "",
      },
      body: JSON.stringify({
        provider: "openai",
        model: "gpt-4o-mini",
        baseUrl: "http://169.254.169.254/latest/meta-data/",
        apiKey: "sk-test",
      }),
    });
    evidence.checks.adminModelWriteSsrf = { status: adminModelWriteSsrf.status, body: await adminModelWriteSsrf.json() };
    if (adminModelWriteSsrf.status !== 400) {
      throw new Error(`Expected 400 for admin SSRF baseUrl write, got ${adminModelWriteSsrf.status}`);
    }

    // 7. P0: NOVA_SANDBOX=local must refuse to start on BOTH 0.0.0.0 and 127.0.0.1 without NOVA_ALLOW_LOCAL=1
    const localGuardAll = await checkLocalGuard(scratchDir, "0.0.0.0");
    const localGuardLoopback = await checkLocalGuard(scratchDir, "127.0.0.1");
    evidence.checks.localNonLoopbackGuard = localGuardAll;
    evidence.checks.localLoopbackGuard = localGuardLoopback;
    if (!localGuardAll.exitedNonZero || !localGuardAll.matchedMessage) {
      throw new Error(`Expected local guard (0.0.0.0) to fail fast: ${JSON.stringify(localGuardAll)}`);
    }
    if (!localGuardLoopback.exitedNonZero || !localGuardLoopback.matchedMessage) {
      throw new Error(`Expected local guard (127.0.0.1) to fail fast: ${JSON.stringify(localGuardLoopback)}`);
    }

    // 8. Per-bot computer isolation via real HTTP API (/api/bots + /api/bots/:id/computer)
    const createBot = async (name) => {
      const res = await fetch(`${BASE}/api/bots`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: `nova_session=${admin.session}; nova_csrf=${admin.csrf}`,
          "x-nova-csrf": admin.csrf ?? "",
        },
        body: JSON.stringify({ name, persona: `Test bot ${name}` }),
      });
      return { status: res.status, body: await res.json() };
    };
    const botA = await createBot("Alpha");
    const botB = await createBot("Beta");
    if (botA.status !== 201 || botB.status !== 201) {
      throw new Error(`Expected 201 creating bots, got ${botA.status} and ${botB.status}`);
    }
    const getComputer = async (id) => {
      const res = await fetch(`${BASE}/api/bots/${encodeURIComponent(id)}/computer`, {
        headers: { cookie: `nova_session=${admin.session}; nova_csrf=${admin.csrf}` },
      });
      return { status: res.status, body: await res.json() };
    };
    const compA = await getComputer(botA.body.bot.id);
    const compB = await getComputer(botB.body.bot.id);
    evidence.checks.perBotComputer = {
      botA: compA.body?.computer,
      botB: compB.body?.computer,
      distinctContainers: compA.body?.computer?.containerName !== compB.body?.computer?.containerName,
      distinctVolumes: compA.body?.computer?.homeVolume !== compB.body?.computer?.homeVolume,
      distinctWorkspaces: compA.body?.computer?.workspace !== compB.body?.computer?.workspace,
    };
    if (
      compA.status !== 200 ||
      compB.status !== 200 ||
      !evidence.checks.perBotComputer.distinctContainers ||
      !evidence.checks.perBotComputer.distinctVolumes ||
      !evidence.checks.perBotComputer.distinctWorkspaces
    ) {
      throw new Error(`Per-bot computer isolation failed: ${JSON.stringify(evidence.checks.perBotComputer)}`);
    }

    evidence.passed = true;
  } finally {
    // Cleanup: kill only the server we spawned and remove scratch dir; keep evidence!
    server.kill("SIGTERM");
    await new Promise((r) => setTimeout(r, 400));
    rmSync(scratchDir, { recursive: true, force: true });

    mkdirSync(EVIDENCE_DIR, { recursive: true });
    writeFileSync(EVIDENCE_FILE, JSON.stringify(evidence, null, 2), "utf8");
  }

  console.log(`VERIFY_NOVA_PASSED evidence=${EVIDENCE_FILE}`);
  if (!evidence.passed) process.exit(1);
}

main().catch((err) => {
  console.error("VERIFY_NOVA_FAILED:", err);
  process.exit(1);
});
