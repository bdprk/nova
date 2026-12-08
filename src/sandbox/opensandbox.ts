import { ConnectionConfig, Sandbox, SandboxException } from "@alibaba-group/opensandbox";
import type {
  SandboxProvider,
  SandboxRunRequest,
  SandboxRunResult,
  SandboxSettings,
  SandboxStatus,
} from "./types.ts";

/**
 * Workspace path inside the OpenSandbox container. The VPS workspace directory
 * is bind-mounted here so files survive between one-shot sandboxes.
 */
export const REMOTE_GUEST_WORKSPACE = "/workspace";

const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_TIMEOUT_MS = 600_000;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const READY_TIMEOUT_SECONDS = 60;

function clampTimeout(value: number | undefined, ceilingSeconds: number): number {
  const ceiling = Math.min(MAX_TIMEOUT_MS, Math.max(1_000, ceilingSeconds * 1_000));
  if (value === undefined || !Number.isFinite(value)) return Math.min(DEFAULT_TIMEOUT_MS, ceiling);
  return Math.min(ceiling, Math.max(1, Math.floor(value)));
}

function toGuestPath(cwd: string | undefined): string {
  const text = cwd?.trim() ?? "";
  if (text.length === 0) return REMOTE_GUEST_WORKSPACE;
  const normalized = text.replace(/\\/g, "/").replace(/^\/+/, "");
  if (normalized.split("/").some((segment) => segment === "..")) {
    throw new Error("Working directory must not contain '..'.");
  }
  return normalized.length === 0 ? REMOTE_GUEST_WORKSPACE : `${REMOTE_GUEST_WORKSPACE}/${normalized}`;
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

function describeError(error: unknown): string {
  if (error instanceof SandboxException) {
    const status = (error as { statusCode?: number }).statusCode;
    return `${error.name}: ${error.message}${status === undefined ? "" : ` (HTTP ${status})`}`;
  }
  return error instanceof Error ? error.message : String(error);
}

export class OpenSandboxProvider implements SandboxProvider {
  readonly mode = "opensandbox" as const;
  private readonly workspaceDir: string;
  private readonly settings: SandboxSettings;
  private readonly config?: ConnectionConfig;
  private readonly configError?: string;

  constructor(options: { workspaceDir: string; settings: SandboxSettings }) {
    this.workspaceDir = options.workspaceDir;
    this.settings = options.settings;
    const server = options.settings.server?.trim();
    if (server === undefined || server.length === 0) {
      this.configError = "AEDOT_SANDBOX_SERVER is not set; no OpenSandbox control plane to talk to.";
      return;
    }
    try {
      this.config = new ConnectionConfig({
        domain: server,
        apiKey: options.settings.apiKey,
        requestTimeoutSeconds: 60,
      });
    } catch (error) {
      this.configError = `Invalid OpenSandbox configuration: ${describeError(error)}`;
    }
  }

  status(): SandboxStatus {
    return {
      mode: "opensandbox",
      available: this.configError === undefined,
      label: "OpenSandbox (remote container)",
      detail:
        this.configError ??
        "Remote container sandbox on your VPS. Each command runs in a fresh sandbox with the workspace mounted and network denied by default.",
      workspace: this.workspaceDir,
      isolated: true,
      guestWorkspace: REMOTE_GUEST_WORKSPACE,
      serverUrl: this.settings.server,
      image: this.settings.image,
      network: this.settings.network,
    };
  }

  async probe(): Promise<{ ok: boolean; detail: string }> {
    if (this.config === undefined) return { ok: false, detail: this.configError ?? "Not configured." };
    try {
      const sandbox = await Sandbox.create({
        connectionConfig: this.config,
        image: this.settings.image,
        timeoutSeconds: 120,
        readyTimeoutSeconds: READY_TIMEOUT_SECONDS,
      });
      try {
        const result = await sandbox.commands.run("echo aedot-probe", { timeoutSeconds: 30 });
        const ok = result.exitCode === 0;
        return { ok, detail: ok ? "Control plane reachable." : `Probe exited ${result.exitCode ?? "unknown"}.` };
      } finally {
        await sandbox.kill().catch(() => undefined);
        await sandbox.close().catch(() => undefined);
      }
    } catch (error) {
      return { ok: false, detail: describeError(error) };
    }
  }

  async run(request: SandboxRunRequest): Promise<SandboxRunResult> {
    if (this.config === undefined) throw new Error(this.configError ?? "OpenSandbox is not configured.");
    const command = request.command.trim();
    if (command.length === 0) throw new Error("Command is empty.");
    const cwd = toGuestPath(request.cwd);
    const timeoutMs = clampTimeout(request.timeoutMs, this.settings.timeoutSeconds);
    const startedAt = performance.now();

    let sandbox: Sandbox | undefined;
    try {
      sandbox = await Sandbox.create({
        connectionConfig: this.config,
        image: this.settings.image,
        timeoutSeconds: Math.ceil(timeoutMs / 1_000) + 60,
        readyTimeoutSeconds: READY_TIMEOUT_SECONDS,
        networkPolicy:
          this.settings.network === "allow"
            ? { defaultAction: "allow" }
            : { defaultAction: "deny", egress: [] },
        volumes: [
          {
            name: "aedot-workspace",
            host: { path: this.workspaceDir },
            mountPath: REMOTE_GUEST_WORKSPACE,
          },
        ],
      });

      const files = request.files ?? [];
      if (files.length > 0) {
        await sandbox.files.writeFiles(
          files.map((file) => ({
            path: file.path.startsWith("/") ? file.path : `${REMOTE_GUEST_WORKSPACE}/${file.path}`,
            data: file.data,
            mode: file.mode,
          })),
        );
      }

      const execution = await sandbox.commands.run(command, {
        workingDirectory: cwd,
        timeoutSeconds: Math.max(1, Math.ceil(timeoutMs / 1_000)),
      });
      const stdout = execution.logs.stdout.map((message) => message.text).join("");
      const stderrParts = execution.logs.stderr.map((message) => message.text);
      if (execution.error !== undefined) {
        const detail = execution.error.value || execution.error.name;
        if (detail.length > 0) stderrParts.push(detail);
      }
      const exitCode = execution.exitCode ?? execution.error?.exitCode ?? null;
      const timedOut = execution.error?.name === "CommandTimeout";
      const stderrText = stderrParts.join("");
      return {
        exitCode: timedOut ? null : exitCode,
        stdout: truncate(stdout),
        stderr: timedOut
          ? appendTimeoutNote(stderrText, timeoutMs)
          : truncate(stderrText),
        timedOut,
        durationMs: Math.round(performance.now() - startedAt),
        sandboxId: sandbox.id,
      };
    } finally {
      if (sandbox !== undefined) {
        await sandbox.kill().catch(() => undefined);
        await sandbox.close().catch(() => undefined);
      }
    }
  }

  async dispose(): Promise<void> {
    if (this.config === undefined) return;
    await this.config.closeTransport().catch(() => undefined);
  }
}
