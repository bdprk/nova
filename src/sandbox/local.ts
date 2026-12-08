import { spawn, type ChildProcess } from "node:child_process";
import { realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import type { SandboxProvider, SandboxRunRequest, SandboxRunResult, SandboxStatus } from "./types.ts";

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 300_000;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const SECRET_ENV_PATTERN = /key|token|secret|password|credential/i;
const PRESERVED_ENV_KEYS = new Set([
  "PATH",
  "PATHEXT",
  "SYSTEMROOT",
  "SYSTEMDRIVE",
  "TEMP",
  "TMP",
  "HOME",
  "USERPROFILE",
  "COMSPEC",
  "WINDIR",
]);

type OutputCapture = {
  readonly chunks: Buffer[];
  bytes: number;
  truncated: boolean;
};

function createCapture(): OutputCapture {
  return { chunks: [], bytes: 0, truncated: false };
}

function appendCapture(capture: OutputCapture, chunk: Buffer): void {
  const remaining = MAX_OUTPUT_BYTES - capture.bytes;
  if (remaining <= 0) {
    capture.truncated = true;
    return;
  }
  if (chunk.byteLength > remaining) {
    capture.chunks.push(chunk.subarray(0, remaining));
    capture.bytes = MAX_OUTPUT_BYTES;
    capture.truncated = true;
    return;
  }
  capture.chunks.push(chunk);
  capture.bytes += chunk.byteLength;
}

function renderCapture(capture: OutputCapture): string {
  const text = Buffer.concat(capture.chunks).toString("utf8");
  return capture.truncated ? `${text}\n... [truncated at ${MAX_OUTPUT_BYTES} bytes]` : text;
}

function hasParentSegment(value: string): boolean {
  return value.split(/[\\/]+/).some((segment) => segment === "..");
}

function isInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  if (rel === "") return true;
  const comparison = process.platform === "win32" ? rel.toLowerCase() : rel;
  return !(comparison === ".." || comparison.startsWith(`..${sep}`) || isAbsolute(rel));
}

function assertRealPathInside(root: string, target: string): void {
  let realRoot: string;
  try {
    realRoot = realpathSync.native(root);
  } catch {
    return;
  }
  let probe = target;
  for (;;) {
    try {
      const realTarget = realpathSync.native(probe);
      if (!isInside(realRoot, realTarget)) {
        throw new Error("Working directory escapes the workspace through a link.");
      }
      return;
    } catch (error) {
      if (error instanceof Error && error.message.includes("escapes the workspace")) throw error;
      const parent = dirname(probe);
      if (parent === probe) return;
      probe = parent;
    }
  }
}

function minimalEnvironment(): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (PRESERVED_ENV_KEYS.has(key.toUpperCase()) || !SECRET_ENV_PATTERN.test(key)) {
      environment[key] = value;
    }
  }
  return environment;
}

function normalizeTimeout(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_TIMEOUT_MS;
  return Math.min(MAX_TIMEOUT_MS, Math.max(1, Math.floor(value)));
}

async function killTree(child: ChildProcess): Promise<void> {
  const pid = child.pid;
  if (pid === undefined) return;
  if (process.platform === "win32") {
    await new Promise<void>((done) => {
      const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
        env: minimalEnvironment(),
      });
      killer.once("error", () => done());
      killer.once("close", () => done());
    });
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {
      // The process is already gone.
    }
  }
}

export class LocalSandboxProvider implements SandboxProvider {
  readonly mode = "local" as const;
  private readonly workspaceDir: string;
  private readonly enabled: boolean;

  constructor(options: { workspaceDir: string; enabled: boolean }) {
    this.workspaceDir = resolve(options.workspaceDir);
    this.enabled = options.enabled;
  }

  status(): SandboxStatus {
    if (!this.enabled) {
      return {
        mode: "local",
        available: false,
        label: "Local command runner",
        detail: "Disabled by configuration",
        workspace: this.workspaceDir,
        isolated: false,
      };
    }
    return {
      mode: "local",
      available: true,
      label: "Local command runner",
      detail: "Runs commands on the host with the workspace as cwd. Not a security boundary.",
      workspace: this.workspaceDir,
      isolated: false,
    };
  }

  async run(request: SandboxRunRequest): Promise<SandboxRunResult> {
    if (!this.enabled) throw new Error("Local command runner is disabled by configuration.");
    const command = request.command.trim();
    if (command.length === 0) throw new Error("Command is empty.");
    const cwd = this.resolveCwd(request.cwd);
    const timeoutMs = normalizeTimeout(request.timeoutMs);
    const startedAt = performance.now();

    return await new Promise<SandboxRunResult>((resolveResult) => {
      const stdoutCapture = createCapture();
      const stderrCapture = createCapture();
      let spawnError: Error | undefined;
      let settled = false;
      let timedOut = false;
      let timer: NodeJS.Timeout | undefined;
      let forceTimer: NodeJS.Timeout | undefined;

      const finish = (exitCode: number | null): void => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        if (forceTimer !== undefined) clearTimeout(forceTimer);
        let stderr = renderCapture(stderrCapture);
        if (spawnError !== undefined) {
          stderr = stderr.length > 0 ? `${stderr}\n${spawnError.message}` : spawnError.message;
        }
        resolveResult({
          exitCode,
          stdout: renderCapture(stdoutCapture),
          stderr,
          timedOut,
          durationMs: Math.round(performance.now() - startedAt),
        });
      };

      let child: ChildProcess;
      try {
        child = spawn(command, {
          cwd,
          env: minimalEnvironment(),
          shell: process.platform === "win32" ? (process.env.ComSpec ?? "cmd.exe") : true,
          windowsHide: true,
          detached: process.platform !== "win32",
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (error) {
        spawnError = error instanceof Error ? error : new Error(String(error));
        finish(null);
        return;
      }

      child.stdout?.on("data", (chunk: Buffer) => appendCapture(stdoutCapture, chunk));
      child.stderr?.on("data", (chunk: Buffer) => appendCapture(stderrCapture, chunk));
      child.once("error", (error) => {
        spawnError = error;
        finish(null);
      });
      child.once("close", (code) => finish(code));

      timer = setTimeout(() => {
        timedOut = true;
        void killTree(child);
        forceTimer = setTimeout(() => finish(null), 5_000);
        forceTimer.unref();
      }, timeoutMs);
      timer.unref();
    });
  }

  async dispose(): Promise<void> {
    // Nothing to release.
  }

  private resolveCwd(requested: string | undefined): string {
    const text = requested?.trim() ?? "";
    if (text.length === 0) return this.workspaceDir;
    if (text.includes("\0")) throw new Error("Working directory contains an invalid character.");
    if (hasParentSegment(text)) throw new Error("Working directory must not contain '..'.");
    const target = isAbsolute(text) ? resolve(text) : resolve(this.workspaceDir, text);
    if (!isInside(this.workspaceDir, target)) throw new Error("Working directory escapes the workspace.");
    assertRealPathInside(this.workspaceDir, target);
    return target;
  }
}
