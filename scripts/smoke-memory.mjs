#!/usr/bin/env node
// End-to-end check of the memory layer against a throwaway server.
//
// Starts `src/server.ts` on a temporary data directory, exercises the HTTP
// memory API (create, hybrid recall, supersede, expiry) and exits non-zero on
// the first failed assertion. It needs no model credentials and never touches
// the real `data/` directory.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dataDir = mkdtempSync(join(tmpdir(), "nova-memory-smoke-"));
const port = Number(process.env.NOVA_SMOKE_PORT ?? 4391);
const base = `http://127.0.0.1:${port}`;
const cookies = new Map();
let csrf = "";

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
    NOVA_MEMORY_VECTORS: "lexical",
  },
  stdio: ["ignore", "pipe", "pipe"],
});

let log = "";
child.stdout.on("data", (chunk) => (log += chunk));
child.stderr.on("data", (chunk) => (log += chunk));

async function waitForServer() {
  for (let attempt = 0; attempt < 160; attempt++) {
    try {
      const response = await fetch(`${base}/api/health`);
      if (response.ok) return;
    } catch {
      // server not listening yet
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`server did not start\n${log}`);
}

function absorbCookies(response) {
  for (const line of response.headers.getSetCookie?.() ?? []) {
    const [pair] = line.split(";");
    const eq = pair.indexOf("=");
    if (eq > 0) cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
  }
}

async function json(path, init = {}) {
  const method = init.method ?? "GET";
  const headers = { ...(init.headers ?? {}) };
  if (typeof init.body === "string" && !Object.keys(headers).some((key) => key.toLowerCase() === "content-type")) {
    headers["content-type"] = "application/json";
  }
  if (cookies.size > 0) headers.cookie = [...cookies].map(([key, value]) => `${key}=${value}`).join("; ");
  if (csrf && !["GET", "HEAD", "OPTIONS"].includes(method)) headers["x-nova-csrf"] = csrf;
  const response = await fetch(`${base}${path}`, { ...init, headers });
  absorbCookies(response);
  return { status: response.status, body: await response.json() };
}

function check(condition, message) {
  if (!condition) throw new Error(`FAILED: ${message}`);
  console.log(`ok - ${message}`);
}

try {
  await waitForServer();
  const registration = await json("/api/auth/register", {
    method: "POST",
    body: JSON.stringify({ username: "admin", password: "{{SECRET_memorysmoke8q}}" }),
  });
  check(registration.status === 200 || registration.status === 201, "the first account registers");
  csrf = registration.body?.csrf ?? "";
  check(csrf.length > 0, "registration returns a CSRF token");

  const boot = (await json("/api/bootstrap")).body;
  check(boot.memoryVectors?.enabled === true, "vector index reports enabled");
  check(boot.memoryVectors?.kind === "lexical", "lexical provider is the default");

  const seeds = [
    { text: "我每周五下午做一次复盘，把本周完成和未完成的事各写三条。", kind: "procedure", tags: ["复盘", "weekly"] },
    { text: "我偏好简洁的中文回答，重要结论先给结论。", kind: "preference", tags: ["风格"] },
    { text: "部署走 GitHub Actions，合并到 main 后自动发到 VPS。", kind: "procedure", tags: ["部署"] },
    { text: "The deploy pipeline runs GitHub Actions and publishes to the staging server.", kind: "procedure", tags: ["deploy"] },
  ];
  for (const seed of seeds) {
    const created = await json("/api/memory", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(seed),
    });
    check(created.status === 201, `created memory: ${seed.text.slice(0, 12)}...`);
  }

  const list = (await json("/api/memory")).body;
  check(list.stats.total === 4, "stats.total counts four memories");
  check(list.vectors.indexed === 4, "four vectors indexed");

  // The offline provider hashes word terms, ASCII trigrams and CJK characters.
  // It does not know synonyms, but it does survive typos that keywords drop.
  const typo = (await json(`/api/memory?q=${encodeURIComponent("deploymnt pipelin")}`)).body;
  check(typo.items.length > 0, "typo query is rescued by the lexical vector index");
  check(typo.items[0].text.toLowerCase().includes("deploy pipeline"), "typo query surfaces the deploy memory first");

  const direct = (await json(`/api/memory?q=${encodeURIComponent("复盘")}`)).body;
  check(direct.items[0]?.text.includes("复盘"), "direct keyword query ranks the right memory first");

  const unrelated = (await json(`/api/memory?q=${encodeURIComponent("quantum chromodynamics")}`)).body;
  check(unrelated.items.length === 0, "unrelated query returns nothing instead of noise");

  const target = list.items.find((item) => item.text.includes("staging server"));
  const superseding = await json("/api/memory", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      text: "The deploy pipeline now targets Cloudflare Workers instead of a VPS.",
      kind: "decision",
      supersedes: [target.id],
    }),
  });
  check(superseding.status === 201, "superseding memory created");

  const after = (await json("/api/memory")).body;
  const exported = (await json("/api/memory/export")).body;
  const oldDeploy = exported.items.find((item) => item.id === target.id);
  check(oldDeploy !== undefined, "old memory is retained for audit");
  check(oldDeploy.validUntil !== undefined, "old memory expired instead of being deleted");
  check(after.stats.expired === 1, "stats reports one expired memory");

  const deployQuery = (await json(`/api/memory?q=${encodeURIComponent("deploy pipeline")}`)).body;
  check(
    !deployQuery.items.some((item) => item.text.includes("staging server")),
    "expired memory no longer ranks for new queries",
  );
  check(
    deployQuery.items.some((item) => item.text.includes("Cloudflare Workers")),
    "the replacement memory does rank",
  );

  console.log("\nALL CHECKS PASSED");
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  console.error("--- server log ---");
  console.error(log.slice(-4000));
  process.exitCode = 1;
} finally {
  child.kill();
  await new Promise((resolve) => setTimeout(resolve, 300));
  rmSync(dataDir, { recursive: true, force: true });
}
