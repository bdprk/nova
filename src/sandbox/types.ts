export type SandboxMode = "none" | "local" | "docker" | "microsandbox" | "opensandbox";

/** How the sandbox may reach the network. Deny is the default. */
export type SandboxNetworkMode = "deny" | "allow";

export type SandboxStatus = {
  mode: SandboxMode;
  available: boolean;
  label: string;
  detail?: string;
  workspace: string;
  /** True only for a provider that is an isolation boundary (VM or container). */
  isolated: boolean;
  /** Path the workspace is mounted at inside the sandbox, if any. */
  guestWorkspace?: string;
  serverUrl?: string;
  image?: string;
  network?: SandboxNetworkMode;
};

export type SandboxRunRequest = {
  command: string;
  cwd?: string;
  timeoutMs?: number;
  /** Files to upload into the sandbox before the command runs. */
  files?: SandboxFile[];
};

export type SandboxFile = {
  /** Absolute path inside the sandbox. */
  path: string;
  data: string;
  mode?: number;
};

export type SandboxRunResult = {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  durationMs: number;
  sandboxId?: string;
};

export type SandboxSettings = {
  readonly mode: SandboxMode;
  /** OCI image used by the VM and remote providers. */
  readonly image: string;
  readonly network: SandboxNetworkMode;
  /** Hard ceiling for a single command. */
  readonly timeoutSeconds: number;
  /** OpenSandbox control-plane address, e.g. "sandbox.example.com:8080". */
  readonly server?: string;
  readonly apiKey?: string;
};

export interface SandboxProvider {
  readonly mode: SandboxMode;
  status(): SandboxStatus;
  run(request: SandboxRunRequest): Promise<SandboxRunResult>;
  dispose(): Promise<void>;
}
