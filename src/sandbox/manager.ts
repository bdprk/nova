import { resolve } from "node:path";
import { DockerSandboxProvider } from "./docker.ts";
import { LocalSandboxProvider } from "./local.ts";
import { MicrosandboxProvider } from "./microsandbox.ts";
import { OpenSandboxProvider } from "./opensandbox.ts";
import type {
  SandboxMode,
  SandboxProvider,
  SandboxRunRequest,
  SandboxRunResult,
  SandboxSettings,
  SandboxStatus,
} from "./types.ts";

class NoneSandboxProvider implements SandboxProvider {
  readonly mode = "none" as const;
  private readonly workspaceDir: string;

  constructor(workspaceDir: string) {
    this.workspaceDir = workspaceDir;
  }

  status(): SandboxStatus {
    return {
      mode: "none",
      available: false,
      label: "No sandbox",
      detail:
        "Command execution is disabled. Set NOVA_SANDBOX to docker, microsandbox, opensandbox, or local to enable it.",
      workspace: this.workspaceDir,
      isolated: false,
    };
  }

  async run(_request: SandboxRunRequest): Promise<SandboxRunResult> {
    throw new Error(
      "Command execution is disabled. Set NOVA_SANDBOX to docker, microsandbox, opensandbox, or local to enable it.",
    );
  }

  async dispose(): Promise<void> {
    // Nothing to release.
  }
}

export class SandboxManager {
  readonly dataDir: string;
  readonly workspaceDir: string;
  readonly settings: SandboxSettings;
  private readonly provider: SandboxProvider;

  constructor(options: { dataDir: string; workspaceDir: string; settings: SandboxSettings }) {
    this.dataDir = options.dataDir;
    this.workspaceDir = resolve(options.workspaceDir);
    this.settings = options.settings;
    this.provider = createProvider(options.settings, this.workspaceDir);
  }

  status(): SandboxStatus {
    return this.provider.status();
  }

  async run(request: SandboxRunRequest): Promise<SandboxRunResult> {
    const status = this.provider.status();
    if (!status.available) {
      throw new Error(`Command execution is unavailable: ${status.detail ?? status.label}`);
    }
    return this.provider.run(request);
  }

  /** Reachability check for the remote provider; other modes report their local readiness. */
  async probe(): Promise<{ ok: boolean; detail: string }> {
    const provider = this.provider;
    if (provider instanceof OpenSandboxProvider) return await provider.probe();
    const status = provider.status();
    return {
      ok: status.available,
      detail: status.detail ?? status.label,
    };
  }

  async dispose(): Promise<void> {
    await this.provider.dispose();
  }
}

function createProvider(settings: SandboxSettings, workspaceDir: string): SandboxProvider {
  switch (settings.mode) {
    case "local":
      return new LocalSandboxProvider({ workspaceDir, enabled: true });
    case "docker":
      return new DockerSandboxProvider({ workspaceDir, settings });
    case "microsandbox":
      return new MicrosandboxProvider({ workspaceDir, settings });
    case "opensandbox":
      // Deprecated: kept for backwards compatibility; prefer "docker".
      return new OpenSandboxProvider({ workspaceDir, settings });
    case "none":
    default:
      return new NoneSandboxProvider(workspaceDir);
  }
}

export { NoneSandboxProvider };
export type { SandboxMode };
