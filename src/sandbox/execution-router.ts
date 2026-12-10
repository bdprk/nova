import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  DockerSandboxProvider,
  deriveDockerScope,
  type DockerContainerLimits,
} from "./docker.ts";
import { LocalSandboxProvider } from "./local.ts";
import { NoneSandboxProvider } from "./manager.ts";
import { MicrosandboxProvider } from "./microsandbox.ts";
import { OpenSandboxProvider } from "./opensandbox.ts";
import type { SandboxProvider, SandboxSettings, SandboxStatus } from "./types.ts";

export type ExecutionTarget = {
  readonly botId?: string;
  readonly scopeKey: string;
  readonly workspaceDir: string;
  readonly containerName: string;
  readonly homeVolume: string;
  readonly image: string;
  readonly limits: Required<DockerContainerLimits>;
};

export type ExecutionRouterOptions = {
  readonly dataDir: string;
  readonly defaultWorkspaceDir: string;
  readonly settings: SandboxSettings;
  readonly userId?: string;
  readonly limits?: DockerContainerLimits;
};

function sanitizeBotSegment(botId: string): string {
  const cleaned = botId.trim().replace(/[^A-Za-z0-9_-]+/g, "_");
  if (!cleaned || cleaned === "." || cleaned === "..") {
    throw new Error(`Invalid botId for workspace routing: ${botId}`);
  }
  return cleaned;
}

/**
 * Resolves per-bot execution targets (isolated workspace, persistent Docker
 * container, and home volume) so each bot gets its own "computer" while
 * legacy conversations without a bot fall back to the account workspace.
 */
export class ExecutionRouter {
  private readonly dataDir: string;
  private readonly defaultWorkspaceDir: string;
  private readonly settings: SandboxSettings;
  private readonly userId: string;
  private readonly limits: Required<DockerContainerLimits>;
  private readonly providers = new Map<string, SandboxProvider>();

  constructor(options: ExecutionRouterOptions) {
    this.dataDir = resolve(options.dataDir);
    this.defaultWorkspaceDir = resolve(options.defaultWorkspaceDir);
    this.settings = options.settings;
    this.userId =
      options.userId ??
      `acct-${createHash("sha256").update(this.dataDir).digest("hex").slice(0, 10)}`;
    this.limits = {
      cpus: options.limits?.cpus ?? 2,
      memory: options.limits?.memory ?? "2g",
      pidsLimit: options.limits?.pidsLimit ?? 512,
      shmSize: options.limits?.shmSize ?? "512m",
    };
  }

  resolveTarget(botId?: string, options?: { createDir?: boolean }): ExecutionTarget {
    const trimmed = botId?.trim();
    const hasBot = Boolean(trimmed && trimmed.length > 0);
    const workspaceDir = hasBot
      ? join(this.dataDir, "bots", sanitizeBotSegment(trimmed!), "workspace")
      : this.defaultWorkspaceDir;
    if (options?.createDir) {
      mkdirSync(workspaceDir, { recursive: true });
    }

    const scopeKey = hasBot ? `${this.userId}:${trimmed!}` : `${this.userId}:account`;
    const derived = deriveDockerScope(scopeKey);
    return {
      botId: hasBot ? trimmed : undefined,
      scopeKey,
      workspaceDir,
      containerName: derived.containerName,
      homeVolume: derived.homeVolume,
      image: this.settings.image,
      limits: this.limits,
    };
  }

  providerFor(botId?: string): SandboxProvider {
    const target = this.resolveTarget(botId, { createDir: true });
    const existing = this.providers.get(target.scopeKey);
    if (existing) return existing;

    const provider = this.createProvider(target);
    this.providers.set(target.scopeKey, provider);
    return provider;
  }

  statusFor(botId?: string): SandboxStatus & { containerName: string; homeVolume: string } {
    const target = this.resolveTarget(botId, { createDir: false });
    const existing = this.providers.get(target.scopeKey);
    const status = existing ? existing.status() : this.createProvider(target).status();
    return {
      ...status,
      containerName: target.containerName,
      homeVolume: target.homeVolume,
    };
  }

  async destroyBot(botId: string, options?: { removeVolume?: boolean }): Promise<void> {
    const target = this.resolveTarget(botId);
    const existing = this.providers.get(target.scopeKey);
    this.providers.delete(target.scopeKey);
    if (existing instanceof DockerSandboxProvider) {
      await existing.destroy(options);
    } else if (existing) {
      await existing.dispose();
    }
  }

  async disposeAll(): Promise<void> {
    const all = [...this.providers.values()];
    this.providers.clear();
    await Promise.all(all.map((p) => p.dispose().catch(() => undefined)));
  }

  private createProvider(target: ExecutionTarget): SandboxProvider {
    switch (this.settings.mode) {
      case "docker":
        return new DockerSandboxProvider({
          workspaceDir: target.workspaceDir,
          settings: this.settings,
          scopeKey: target.scopeKey,
          containerName: target.containerName,
          homeVolume: target.homeVolume,
          limits: target.limits,
        });
      case "microsandbox":
        return new MicrosandboxProvider({
          workspaceDir: target.workspaceDir,
          settings: this.settings,
        });
      case "local":
        return new LocalSandboxProvider({
          workspaceDir: target.workspaceDir,
          enabled: true,
        });
      case "opensandbox":
        return new OpenSandboxProvider({
          workspaceDir: target.workspaceDir,
          settings: this.settings,
        });
      case "none":
      default:
        return new NoneSandboxProvider(target.workspaceDir);
    }
  }
}
