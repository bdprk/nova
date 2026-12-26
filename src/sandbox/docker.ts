import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { promisify } from "node:util";
import type {
  SandboxProvider,
  SandboxRunRequest,
  SandboxRunResult,
  SandboxSettings,
  SandboxStatus,
} from "./types.ts";

const execFileAsync = promisify(execFile);

export const DOCKER_GUEST_WORKSPACE = "/workspace";
const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_TIMEOUT_MS = 600_000;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const DEFAULT_IDLE_STOP_MS = 30 * 60 * 1000;

export type DockerContainerLimits = {
  cpus?: number;
  memory?: string;
  pidsLimit?: number;
  shmSize?: string;
};

export type DockerProviderOptions = {
  workspaceDir: string;
  settings: SandboxSettings;
  /** Optional logical scope such as `${userId}:${botId}`. Defaults to workspaceDir. */
  scopeKey?: string;
  containerName?: string;
  homeVolume?: string;
  limits?: DockerContainerLimits;
  idleStopMs?: number;
  /** Docker network name when settings.network === "allow". Defaults to bridge. */
  allowNetworkName?: string;
  /** Optional read-only skills directory mounted at /skills. */
  skillsDir?: string;
};

function sanitizeToken(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return cleaned || "default";
}

export function deriveDockerScope(scopeKey: string): {
  containerName: string;
  homeVolume: string;
  scopeHash: string;
} {
  const scopeHash = createHash("sha256").update(scopeKey).digest("hex").slice(0, 12);
  const label = sanitizeToken(scopeKey.split(/[/\\:]/).filter(Boolean).slice(-2).join("-"));
  return {
    containerName: `nova-${label}-${scopeHash}`,
    homeVolume: `nova-home-${label}-${scopeHash}`,
    scopeHash,
  };
}

function clampTimeout(value: number | undefined, ceilingSeconds: number): number {
  const ceiling = Math.min(MAX_TIMEOUT_MS, Math.max(1_000, ceilingSeconds * 1_000));
  if (value === undefined || !Number.isFinite(value)) return Math.min(DEFAULT_TIMEOUT_MS, ceiling);
  return Math.min(ceiling, Math.max(1, Math.floor(value)));
}

function toGuestPath(cwd: string | undefined): string {
  const text = cwd?.trim() ?? "";
  if (text.length === 0) return DOCKER_GUEST_WORKSPACE;
  const normalized = text.replace(/\\/g, "/").replace(/^\/+/, "");
  if (normalized.split("/").some((segment) => segment === "..")) {
    throw new Error("Working directory must not contain '..'.");
  }
  return normalized.length === 0 ? DOCKER_GUEST_WORKSPACE : `${DOCKER_GUEST_WORKSPACE}/${normalized}`;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function truncate(text: string): string {
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes <= MAX_OUTPUT_BYTES) return text;
  return `${Buffer.from(text, "utf8").subarray(0, MAX_OUTPUT_BYTES).toString("utf8")}\n... [truncated at ${MAX_OUTPUT_BYTES} bytes]`;
}

export function buildDockerRunArgs(options: {
  containerName: string;
  homeVolume: string;
  workspaceDir: string;
  image: string;
  network: "deny" | "allow";
  allowNetworkName?: string;
  skillsDir?: string;
  scopeHash: string;
  limits?: DockerContainerLimits;
}): string[] {
  const cpus = String(options.limits?.cpus ?? 2);
  const memory = options.limits?.memory ?? "2g";
  const pidsLimit = String(options.limits?.pidsLimit ?? 512);
  const shmSize = options.limits?.shmSize ?? "512m";
  const networkArg = options.network === "allow" ? (options.allowNetworkName ?? "bridge") : "none";

  const args: string[] = [
    "run",
    "-d",
    "--name",
    options.containerName,
    "--label",
    "nova.managed=true",
    "--label",
    `nova.scope=${options.scopeHash}`,
    "--cpus",
    cpus,
    "--memory",
    memory,
    "--pids-limit",
    pidsLimit,
    "--shm-size",
    shmSize,
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--read-only",
    "--tmpfs",
    "/tmp:rw,noexec,nosuid,size=512m",
    "-v",
    `${resolve(options.workspaceDir)}:${DOCKER_GUEST_WORKSPACE}`,
    "-v",
    `${options.homeVolume}:/home/node`,
    "--workdir",
    DOCKER_GUEST_WORKSPACE,
    "--network",
    networkArg,
  ];
  if (options.skillsDir) {
    args.push("-v", `${resolve(options.skillsDir)}:/skills:ro`);
  }
  args.push(options.image);
  return args;
}

let cachedDockerCheck: { expiresAt: number; error: string | undefined } | undefined;
let dockerCheckInFlight: Promise<string | undefined> | undefined;
const DOCKER_CHECK_TTL_MS = 10_000;

function dockerCheckIsFresh(): boolean {
  return cachedDockerCheck !== undefined && Date.now() < cachedDockerCheck.expiresAt;
}

/**
 * Probe the docker daemon without blocking the event loop. This used to run
 * execFileSync on the status() hot path, so a slow or hung daemon stalled
 * every HTTP request for up to five seconds each time the ten-second cache
 * expired. The synchronous status() view now reports the cached verdict and
 * refreshes in the background; the async entry points below await the real
 * probe before acting on it.
 */
function refreshDockerCheck(): Promise<string | undefined> {
  dockerCheckInFlight ??= (async () => {
    let error: string | undefined;
    try {
      await execFileAsync("docker", ["version", "--format", "{{.Server.Version}}"], {
        timeout: 5_000,
      });
    } catch (err) {
      error = `Docker daemon unavailable: ${err instanceof Error ? err.message : String(err)}`;
    }
    cachedDockerCheck = { expiresAt: Date.now() + DOCKER_CHECK_TTL_MS, error };
    dockerCheckInFlight = undefined;
    return error;
  })();
  return dockerCheckInFlight;
}

export class DockerSandboxProvider implements SandboxProvider {
  readonly mode = "docker" as const;
  readonly containerName: string;
  readonly homeVolume: string;
  readonly scopeHash: string;
  private readonly workspaceDir: string;
  private readonly settings: SandboxSettings;
  private readonly limits?: DockerContainerLimits;
  private readonly allowNetworkName?: string;
  private readonly skillsDir?: string;
  private readonly idleStopMs: number;

  private ensurePromise?: Promise<void>;
  private activeExecs = 0;
  private idleTimer?: NodeJS.Timeout;

  constructor(options: DockerProviderOptions) {
    this.workspaceDir = resolve(options.workspaceDir);
    this.settings = options.settings;
    const derived = deriveDockerScope(options.scopeKey ?? this.workspaceDir);
    this.containerName = options.containerName ?? derived.containerName;
    this.homeVolume = options.homeVolume ?? derived.homeVolume;
    this.scopeHash = derived.scopeHash;
    this.limits = options.limits;
    this.allowNetworkName = options.allowNetworkName;
    this.skillsDir = options.skillsDir;
    this.idleStopMs = options.idleStopMs ?? DEFAULT_IDLE_STOP_MS;
  }

  /**
   * Synchronous view for status(): never blocks. Returns the cached verdict
   * and starts a background refresh when the cache is stale, so a cold cache
   * optimistically reports "available" for at most one probe round-trip.
   */
  private daemonUnavailableReason(): string | undefined {
    if (!dockerCheckIsFresh()) void refreshDockerCheck().catch(() => undefined);
    return cachedDockerCheck?.error;
  }

  /** Authoritative verdict for the async entry points: probes when stale. */
  private async daemonUnavailableReasonAsync(): Promise<string | undefined> {
    if (dockerCheckIsFresh()) return cachedDockerCheck?.error;
    return await refreshDockerCheck();
  }

  status(): SandboxStatus {
    const unavailableReason = this.daemonUnavailableReason();
    return {
      mode: "docker",
      available: unavailableReason === undefined,
      label: `Docker (${this.containerName})`,
      detail:
        unavailableReason ??
        `Persistent per-bot Docker container (${this.containerName}) with workspace bind mount and home volume (${this.homeVolume}).`,
      workspace: this.workspaceDir,
      isolated: true,
      guestWorkspace: DOCKER_GUEST_WORKSPACE,
      image: this.settings.image,
      network: this.settings.network,
    };
  }

  async containerState(): Promise<"running" | "exited" | "missing" | "unknown"> {
    if ((await this.daemonUnavailableReasonAsync()) !== undefined) return "unknown";
    try {
      const { stdout } = await execFileAsync(
        "docker",
        ["inspect", "--format", "{{.State.Status}}", this.containerName],
        { timeout: 10_000 },
      );
      const state = stdout.trim();
      if (state === "running") return "running";
      if (state.length > 0) return "exited";
      return "missing";
    } catch {
      return "missing";
    }
  }

  async ensureRunning(): Promise<void> {
    const unavailableReason = await this.daemonUnavailableReasonAsync();
    if (unavailableReason !== undefined) throw new Error(unavailableReason);
    if (this.ensurePromise) return this.ensurePromise;
    this.ensurePromise = (async () => {
      const state = await this.containerState();
      if (state === "running") return;
      if (state === "exited") {
        await execFileAsync("docker", ["start", this.containerName], { timeout: 30_000 });
        return;
      }
      const args = buildDockerRunArgs({
        containerName: this.containerName,
        homeVolume: this.homeVolume,
        workspaceDir: this.workspaceDir,
        image: this.settings.image,
        network: this.settings.network,
        allowNetworkName: this.allowNetworkName,
        skillsDir: this.skillsDir,
        scopeHash: this.scopeHash,
        limits: this.limits,
      });
      await execFileAsync("docker", args, { timeout: 60_000 });
    })().finally(() => {
      this.ensurePromise = undefined;
    });
    return this.ensurePromise;
  }

  async run(request: SandboxRunRequest): Promise<SandboxRunResult> {
    const unavailableReason = await this.daemonUnavailableReasonAsync();
    if (unavailableReason !== undefined) throw new Error(unavailableReason);
    const command = request.command.trim();
    if (command.length === 0) throw new Error("Command is empty.");

    const cwd = toGuestPath(request.cwd);
    const timeoutMs = clampTimeout(request.timeoutMs, this.settings.timeoutSeconds);
    const timeoutSec = Math.max(1, Math.ceil(timeoutMs / 1000));
    const startedAt = performance.now();

    this.clearIdleTimer();
    this.activeExecs++;
    try {
      await this.ensureRunning();

      for (const file of request.files ?? []) {
        const rel = file.path.trim().replace(/\\/g, "/").replace(/^\/+/, "");
        if (!rel || rel.split("/").some((seg) => seg === "..")) {
          throw new Error(`Invalid sandbox file path: ${file.path}`);
        }
        const target = `${DOCKER_GUEST_WORKSPACE}/${rel}`;
        const b64 = Buffer.from(file.data, "utf8").toString("base64");
        const writeCmd = `mkdir -p "$(dirname ${shellQuote(target)})" && printf '%s' ${shellQuote(b64)} | base64 -d > ${shellQuote(target)}`;
        await execFileAsync("docker", ["exec", this.containerName, "/bin/sh", "-c", writeCmd], {
          timeout: 15_000,
        });
      }

      // Wrap in container-side `timeout -k 5` so timed-out commands are actually
      // killed inside the persistent container rather than leaving orphan processes.
      // The message goes through printf with the whole text single-quoted: a cwd
      // containing " or $ must not be able to break out of the echo's quoting.
      const missingDirMsg = shellQuote(`nova: no such working directory: ${cwd}`);
      const innerScript = `cd ${shellQuote(cwd)} 2>/dev/null || { printf '%s\\n' ${missingDirMsg} >&2; exit 127; }\n${command}`;
      const wrapped = `if command -v timeout >/dev/null 2>&1; then exec timeout -k 5 ${timeoutSec}s /bin/sh -c ${shellQuote(innerScript)}; else exec /bin/sh -c ${shellQuote(innerScript)}; fi`;
      try {
        const { stdout, stderr } = await execFileAsync(
          "docker",
          ["exec", this.containerName, "/bin/sh", "-c", wrapped],
          {
            timeout: timeoutMs + 5_000,
            maxBuffer: MAX_OUTPUT_BYTES * 2,
          },
        );
        return {
          exitCode: 0,
          stdout: truncate(stdout),
          stderr: truncate(stderr),
          timedOut: false,
          durationMs: Math.round(performance.now() - startedAt),
          sandboxId: this.containerName,
        };
      } catch (error) {
        const err = error as {
          code?: number | string;
          killed?: boolean;
          signal?: string;
          stdout?: string;
          stderr?: string;
          message?: string;
        };
        const elapsedMs = performance.now() - startedAt;
        const timedOut = Boolean(
          err.killed ||
            err.signal === "SIGTERM" ||
            ((err.code === 124 || err.code === 137) && elapsedMs >= timeoutMs - 200),
        );
        const exitCode = typeof err.code === "number" && !timedOut ? err.code : timedOut ? null : 1;
        return {
          exitCode,
          stdout: truncate(err.stdout ?? ""),
          stderr: timedOut
            ? truncate(`${err.stderr ?? ""}\nCommand timed out after ${timeoutMs} ms.`.trim())
            : truncate(err.stderr ?? err.message ?? String(error)),
          timedOut,
          durationMs: Math.round(performance.now() - startedAt),
          sandboxId: this.containerName,
        };
      }
    } finally {
      this.activeExecs = Math.max(0, this.activeExecs - 1);
      if (this.activeExecs === 0) {
        this.scheduleIdleStop();
      }
    }
  }

  /** Stop the container while preserving both container state and home volume. */
  async stop(): Promise<void> {
    this.clearIdleTimer();
    if ((await this.daemonUnavailableReasonAsync()) !== undefined) return;
    await execFileAsync("docker", ["stop", "-t", "5", this.containerName], {
      timeout: 20_000,
    }).catch(() => undefined);
  }

  /** Permanently remove the container and optionally its persistent home volume. */
  async destroy(options?: { removeVolume?: boolean }): Promise<void> {
    this.clearIdleTimer();
    if ((await this.daemonUnavailableReasonAsync()) !== undefined) return;
    await execFileAsync("docker", ["rm", "-f", this.containerName], {
      timeout: 20_000,
    }).catch(() => undefined);
    if (options?.removeVolume) {
      await execFileAsync("docker", ["volume", "rm", "-f", this.homeVolume], {
        timeout: 20_000,
      }).catch(() => undefined);
    }
  }

  async dispose(): Promise<void> {
    await this.stop();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== undefined) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
  }

  private scheduleIdleStop(): void {
    if (this.idleStopMs <= 0) return;
    this.clearIdleTimer();
    this.idleTimer = setTimeout(() => {
      if (this.activeExecs === 0) {
        void this.stop();
      }
    }, this.idleStopMs);
    this.idleTimer.unref();
  }
}
