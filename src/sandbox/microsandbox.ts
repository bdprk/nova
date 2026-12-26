import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { NetworkPolicy, Sandbox, isRuntimeInstalled, resolveRuntime } from "microsandbox";
import type { ExecHandle } from "microsandbox";
import type {
  SandboxProvider,
  SandboxRunRequest,
  SandboxRunResult,
  SandboxSettings,
  SandboxStatus,
} from "./types.ts";

/**
 * Workspace path inside the guest. The host workspace is bind-mounted here so
 * files the agent writes are immediately visible to the user, while the rest of
 * the host filesystem stays outside the VM.
 */
export const GUEST_WORKSPACE = "/workspace";

const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_TIMEOUT_MS = 600_000;
const MAX_OUTPUT_BYTES = 1024 * 1024;
/**
 * Derive a deterministic, workspace-scoped VM name so multiple user shards or
 * bots on the same host never collide on a shared `"nova"` microVM.
 */
export function deriveMicrosandboxName(workspaceDir: string): string {
  const digest = createHash("sha256").update(resolve(workspaceDir)).digest("hex").slice(0, 12);
  return `nova-${digest}`;
}
/**
 * The VM is reused across commands, so it must not be capped by wall-clock time
 * (that would kill it mid-session). It is stopped after being idle instead.
 */
const MIN_IDLE_TIMEOUT_SECONDS = 600;

function clampTimeout(value: number | undefined, ceilingSeconds: number): number {
  const ceiling = Math.min(MAX_TIMEOUT_MS, Math.max(1_000, ceilingSeconds * 1_000));
  if (value === undefined || !Number.isFinite(value)) return Math.min(DEFAULT_TIMEOUT_MS, ceiling);
  return Math.min(ceiling, Math.max(1, Math.floor(value)));
}

function toGuestPath(cwd: string | undefined): string {
  const text = cwd?.trim() ?? "";
  if (text.length === 0) return GUEST_WORKSPACE;
  const normalized = text.replace(/\\/g, "/").replace(/^\/+/, "");
  if (normalized.split("/").some((segment) => segment === "..")) {
    throw new Error("Working directory must not contain '..'.");
  }
  return normalized.length === 0 ? GUEST_WORKSPACE : `${GUEST_WORKSPACE}/${normalized}`;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function isTimeoutError(error: unknown): boolean {
  const name = (error as { name?: string } | undefined)?.name;
  return name === "ExecTimeoutError";
}

export class MicrosandboxProvider implements SandboxProvider {
  readonly mode = "microsandbox" as const;
  readonly sandboxName: string;
  private readonly workspaceDir: string;
  private readonly settings: SandboxSettings;
  private readonly unavailableReason?: string;
  private active?: Sandbox;

  constructor(options: { workspaceDir: string; settings: SandboxSettings; sandboxName?: string }) {
    this.workspaceDir = options.workspaceDir;
    this.settings = options.settings;
    this.sandboxName = options.sandboxName ?? deriveMicrosandboxName(options.workspaceDir);
    if (process.platform !== "win32" && process.platform !== "linux" && process.platform !== "darwin") {
      this.unavailableReason = `microsandbox does not support ${process.platform}.`;
      return;
    }
    try {
      if (!isRuntimeInstalled()) {
        this.unavailableReason =
          "The microsandbox runtime is not installed. Run `npx microsandbox install` or set MSB_PATH.";
        return;
      }
      resolveRuntime();
    } catch (error) {
      this.unavailableReason = `microsandbox runtime unavailable: ${
        error instanceof Error ? error.message : String(error)
      }`;
    }
  }

  status(): SandboxStatus {
    return {
      mode: "microsandbox",
      available: this.unavailableReason === undefined,
      label: "microsandbox (microVM)",
      detail:
        this.unavailableReason ??
        "Hardware-isolated Linux microVM. Only the workspace directory is mounted; commands cannot reach host files.",
      workspace: this.workspaceDir,
      isolated: true,
      guestWorkspace: GUEST_WORKSPACE,
      image: this.settings.image,
      network: this.settings.network,
    };
  }

  async run(request: SandboxRunRequest): Promise<SandboxRunResult> {
    if (this.unavailableReason !== undefined) throw new Error(this.unavailableReason);
    const command = request.command.trim();
    if (command.length === 0) throw new Error("Command is empty.");
    const cwd = toGuestPath(request.cwd);
    const timeoutMs = clampTimeout(request.timeoutMs, this.settings.timeoutSeconds);
    const startedAt = performance.now();

    const sandbox = await this.ensureSandbox();
    for (const file of request.files ?? []) {
      const target = file.path.startsWith("/") ? file.path : `${GUEST_WORKSPACE}/${file.path}`;
      await sandbox.fs().write(target, file.data);
    }

    // The message goes through printf with the whole text single-quoted: a cwd
    // containing " or $ must not be able to break out of the echo's quoting.
    const missingDirMsg = shellQuote(`nova: no such working directory: ${cwd}`);
    const script = `cd ${shellQuote(cwd)} 2>/dev/null || { printf '%s\\n' ${missingDirMsg} >&2; exit 127; }\n${command}`;
    let handle: ExecHandle | undefined;
    let timedOut = false;
    try {
      handle = await sandbox.execStreamWith("/bin/sh", (builder) => builder.arg("-c").arg(script));
      const timer = setTimeout(() => {
        timedOut = true;
        void handle?.kill().catch(() => undefined);
      }, timeoutMs);
      timer.unref();
      try {
        const output = await handle.collect();
        return {
          exitCode: timedOut ? null : output.code,
          stdout: truncate(output.stdout()),
          stderr: timedOut
            ? appendTimeoutNote(output.stderr(), timeoutMs)
            : truncate(output.stderr()),
          timedOut,
          durationMs: Math.round(performance.now() - startedAt),
          sandboxId: sandbox.name,
        };
      } finally {
        clearTimeout(timer);
      }
    } catch (error) {
      if (timedOut || isTimeoutError(error)) {
        return {
          exitCode: null,
          stdout: "",
          stderr: `Command timed out after ${timeoutMs} ms.`,
          timedOut: true,
          durationMs: Math.round(performance.now() - startedAt),
          sandboxId: sandbox.name,
        };
      }
      await this.reset();
      throw error;
    }
  }

  async dispose(): Promise<void> {
    await this.reset();
  }

  private async reset(): Promise<void> {
    const sandbox = this.active;
    this.active = undefined;
    if (sandbox === undefined) return;
    await sandbox.kill().catch(() => undefined);
  }

  private async ensureSandbox(): Promise<Sandbox> {
    if (this.active !== undefined) {
      try {
        const status = await this.active.status();
        if (status === "running") return this.active;
      } catch {
        // Fall through and rebuild the sandbox.
      }
      await this.reset();
    }

    const builder = Sandbox.builder(this.sandboxName)
      .image(this.settings.image)
      .cpus(2)
      .memory(1024)
      .workdir(GUEST_WORKSPACE)
      .idleTimeoutSeconds(Math.max(MIN_IDLE_TIMEOUT_SECONDS, this.settings.timeoutSeconds * 2))
      .volume(GUEST_WORKSPACE, (mount) => mount.bind(this.workspaceDir))
      .network((network) =>
        network.policy(
          this.settings.network === "allow" ? NetworkPolicy.allowAll() : NetworkPolicy.none(),
        ),
      );
    this.active = await builder.connectOrCreate();
    return this.active;
  }
}

function truncate(text: string): string {
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes <= MAX_OUTPUT_BYTES) return text;
  return `${Buffer.from(text, "utf8").subarray(0, MAX_OUTPUT_BYTES).toString("utf8")}\n... [truncated at ${MAX_OUTPUT_BYTES} bytes]`;
}

function appendTimeoutNote(stderr: string, timeoutMs: number): string {
  const note = `Command timed out after ${timeoutMs} ms.`;
  const existing = truncate(stderr).trimEnd();
  return existing.length === 0 ? note : `${existing}\n${note}`;
}
