#!/usr/bin/env node
/**
 * Shared harness for nova's HTTP integration tests.
 *
 * Every one of these tests used to repeat the same 80–100 lines: temp dirs,
 * a free port, the server spawn with the same env defaults, a cookie jar, a
 * JSON call helper, a check recorder, a health loop and cleanup. This module is
 * the single copy. Tests keep only their scenario and assertions.
 */
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function freePort() {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.listen(0, "127.0.0.1", () => {
      const port = probe.address().port;
      probe.close(() => resolve(port));
    });
  });
}

export function cookieJar() {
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

/**
 * Start one disposable nova and return its scenario helpers.
 *
 * `env` overrides the defaults, so a test can set its provider/model/stub URL
 * without repeating the paths, channel and sandbox settings.
 */
export async function createNovaHarness({ prefix = "nova-test", env = {}, workspace = false } = {}) {
  const root = process.cwd();
  const runRoot = mkdtempSync(join(tmpdir(), `${prefix}-`));
  const dataDir = join(runRoot, "data");
  const piDir = join(runRoot, "pi");
  const workspaceDir = join(runRoot, "workspace");
  for (const dir of [dataDir, piDir, ...(workspace ? [workspaceDir] : [])]) mkdirSync(dir, { recursive: true });

  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const runtimeSettingsPath = join(runRoot, "runtime.json");
  const log = { text: "" };
  const jar = cookieJar();
  const results = [];

  const child = spawn(process.execPath, ["--import", "tsx", join(root, "src", "server.ts")], {
    cwd: root,
    env: {
      ...process.env,
      NOVA_PORT: String(port),
      NOVA_DATA_DIR: dataDir,
      HOME: runRoot,
      USERPROFILE: runRoot,
      NOVA_RUNTIME_SETTINGS_PATH: runtimeSettingsPath,
      NOVA_CHANNELS_AUTOSTART: "false",
      NOVA_ALLOW_PRIVATE_FETCH: "true",
      NOVA_SANDBOX: "none",
      NOVA_MEMORY_VECTORS: "off",
      PI_AGENT_DIR: piDir,
      ...(workspace ? { NOVA_WORKSPACE: workspaceDir } : {}),
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (chunk) => (log.text += chunk));
  child.stderr.on("data", (chunk) => (log.text += chunk));

  async function callWith(session, path, init = {}) {
    const { csrf, ...fetchInit } = init;
    const headers = { ...(fetchInit.headers ?? {}) };
    if (
      typeof fetchInit.body === "string" &&
      !Object.keys(headers).some((key) => key.toLowerCase() === "content-type")
    ) {
      headers["content-type"] = "application/json";
    }
    const cookie = session.header();
    if (cookie) headers.cookie = cookie;
    if (csrf) headers["x-nova-csrf"] = csrf;
    const response = await fetch(`${base}${path}`, { ...fetchInit, headers });
    session.absorb(response);
    const text = await response.text();
    let body = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = text;
    }
    return { status: response.status, body, headers: response.headers };
  }

  async function call(path, init = {}, csrf) {
    return callWith(jar, path, csrf ? { ...init, csrf } : init);
  }

  function newSession() {
    const sessionJar = cookieJar();
    return {
      jar: sessionJar,
      call: (path, init = {}) => callWith(sessionJar, path, init),
    };
  }

  return {
    root,
    runRoot,
    dataDir,
    piDir,
    workspaceDir,
    port,
    base,
    runtimeSettingsPath,
    child,
    jar,
    log,
    results,
    call,
    newSession,
    check(name, actual, expected) {
      const ok = JSON.stringify(actual) === JSON.stringify(expected);
      results.push({ name, ok });
      console.log(`${ok ? "PASS" : "FAIL"}  ${name}  (${JSON.stringify(actual)} vs ${JSON.stringify(expected)})`);
      return ok;
    },
    async start() {
      for (let attempt = 0; attempt < 240; attempt += 1) {
        try {
          if ((await fetch(`${base}/api/health`)).ok) return this;
        } catch {
          // still booting
        }
        await sleep(250);
      }
      throw new Error(`server did not boot\n${log.text.slice(-2500)}`);
    },
    async stop() {
      child.kill();
      // SQLite can keep the shard file open for a moment on Windows. Wait for
      // the process, then retry the temp-tree delete instead of racing it.
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 2_000);
        child.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
      try {
        rmSync(runRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      } catch {
        // A leftover temp directory is not a test failure.
      }
      const failed = results.filter((entry) => !entry.ok);
      console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
      if (failed.length > 0) {
        console.log(`failed: ${failed.map((entry) => entry.name).join(", ")}`);
        if (process.exitCode === undefined) process.exitCode = 1;
      }
    },
  };
}