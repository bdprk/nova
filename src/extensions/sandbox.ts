import { createHash } from "node:crypto";
import { defineExtension, defineTool, section } from "@earendil-works/pi-durable";
import { int, obj, opt, str } from "@earendil-works/pi-schema";
import type { SandboxManager } from "../sandbox/manager.ts";
import type { SandboxProvider } from "../sandbox/types.ts";
import { approvalGate } from "./approval.ts";

const MAX_TEXT_CHARS = 12_000;

type SandboxPolicyDecision = {
  action: "allow" | "ask" | "deny" | "default";
  reason?: string;
};

export type SandboxPolicy = {
  evaluate: (context: { tool: string; command: string }) => SandboxPolicyDecision;
};

function truncate(text: string): { text: string; truncated: boolean } {
  if (text.length <= MAX_TEXT_CHARS) return { text, truncated: false };
  return { text: `${text.slice(0, MAX_TEXT_CHARS)}\n... [truncated]`, truncated: true };
}

function errorResult(text: string, details?: Record<string, string | number | boolean | null>) {
  return {
    isError: true,
    output: [{ type: "text" as const, text }],
    ...(details === undefined ? {} : { details }),
  };
}

export type SandboxExtensionOptions = {
  /** Resolve a per-bot/per-conversation SandboxProvider dynamically. */
  resolveProvider?: (conversationId?: string) => Promise<SandboxProvider>;
};

export function createSandboxExtension(
  manager: SandboxManager,
  policy: SandboxPolicy,
  options?: SandboxExtensionOptions,
) {
  const resolveTarget = async (conversationId?: string): Promise<Pick<SandboxProvider, "status" | "run">> => {
    if (options?.resolveProvider) return options.resolveProvider(conversationId);
    return manager;
  };
  return defineExtension({
    name: "nova-sandbox",
    sections: [
      section("sandbox", () => {
        const status = manager.status();
        const modeLine = status.isolated
          ? `Command execution runs inside ${status.label}. This is a real isolation boundary: only the workspace is visible, and the host filesystem is not reachable.`
          : status.mode === "local"
            ? "Command execution runs directly on the host with the workspace as the working directory. This is not a VM or container and is not a security boundary. Do not describe or treat it as isolation."
            : "Command execution is disabled. Do not claim you ran a command.";
        return [
          modeLine,
          status.guestWorkspace === undefined
            ? `Workspace on disk: ${status.workspace}`
            : `The workspace is mounted at ${status.guestWorkspace} inside the sandbox; paths passed to cwd are relative to it.`,
          `Network access inside the sandbox is ${status.network === "allow" ? "allowed" : "denied by default"}.`,
          "Use run_command only for work the user asked for, and ask before destructive commands.",
        ].join("\n");
      }),
    ],
    tools: [
      defineTool({
        name: "sandbox_status",
        description: "Report how command execution is configured for this agent and whether it is available.",
        parameters: obj({}),
        execute: async (_args, api) => {
          const target = await resolveTarget(api.conversationId ? String(api.conversationId) : undefined);
          const status = target.status();
          const lines = [
            `Mode: ${status.mode}`,
            `Available: ${status.available ? "yes" : "no"}`,
            `Label: ${status.label}`,
            `Isolated: ${status.isolated ? "yes" : "no"}`,
            `Detail: ${status.detail ?? "(none)"}`,
            `Workspace: ${status.workspace}`,
            `Guest workspace: ${status.guestWorkspace ?? "(not applicable)"}`,
            `Network: ${status.network ?? "(not applicable)"}`,
          ];
          return {
            output: [{ type: "text", text: lines.join("\n") }],
            details: {
              mode: status.mode,
              available: status.available,
              label: status.label,
              isolated: status.isolated,
              detail: status.detail ?? null,
              workspace: status.workspace,
              guestWorkspace: status.guestWorkspace ?? null,
              network: status.network ?? null,
            },
          };
        },
      }),
      defineTool({
        name: "run_command",
        description:
          "Run a shell command in the configured sandbox (microVM, remote container, or the host when explicitly set to local). cwd is relative to the workspace. Disabled when no sandbox is configured.",
        parameters: obj({
          command: str({ description: "Command line to run.", minLength: 1, maxLength: 8000 }),
          cwd: opt(str({ description: "Working directory relative to the workspace; defaults to the workspace root." })),
          timeout_ms: opt(
            int({ minimum: 1, maximum: 300_000, description: "Timeout in milliseconds (default 30000, maximum 300000)." }),
          ),
        }),
        execute: async (args, api, context) => {
          const target = await resolveTarget(api.conversationId ? String(api.conversationId) : undefined);
          const status = target.status();
          if (!status.available) {
            return errorResult(`Command execution is unavailable: ${status.detail ?? status.label}`, {
              available: false,
              mode: status.mode,
            });
          }

          let decision: SandboxPolicyDecision;
          try {
            decision = policy.evaluate({ tool: "run_command", command: args.command });
          } catch (error) {
            return errorResult(
              `Command blocked: policy evaluation failed: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
          if (decision.action === "deny") {
            return errorResult(`Command denied by policy${decision.reason ? `: ${decision.reason}` : "."}`);
          }
          if (decision.action === "ask") {
            const commandHash = createHash("sha256").update(args.command).digest("hex").slice(0, 16);
            const gate = await approvalGate(api, context, {
              tool: "run_command",
              summary: `Run: ${args.command.length > 160 ? `${args.command.slice(0, 160)}…` : args.command}`,
              arguments: {
                command: args.command.slice(0, 2_000),
                cwd: args.cwd ?? null,
                sandbox: status.mode,
              },
              scope: `run_command:${commandHash}`,
            });
            if (gate.kind === "park") return gate.park as never;
            if (gate.kind !== "allowed") return errorResult(gate.message);
          }

          try {
            const result = await target.run({
              command: args.command,
              cwd: args.cwd,
              timeoutMs: args.timeout_ms,
            });
            const stdout = truncate(result.stdout);
            const stderr = truncate(result.stderr);
            const text = [
              `Exit code: ${result.exitCode === null ? "none" : result.exitCode}`,
              `Duration: ${result.durationMs} ms`,
              `Timed out: ${result.timedOut ? "yes" : "no"}`,
              "",
              "stdout:",
              stdout.text.length > 0 ? stdout.text : "(empty)",
              "",
              "stderr:",
              stderr.text.length > 0 ? stderr.text : "(empty)",
            ].join("\n");
            return {
              output: [{ type: "text", text }],
              details: {
                exitCode: result.exitCode,
                durationMs: result.durationMs,
                timedOut: result.timedOut,
                stdoutTruncated: stdout.truncated,
                stderrTruncated: stderr.truncated,
              },
            };
          } catch (error) {
            return errorResult(`Command failed: ${error instanceof Error ? error.message : String(error)}`);
          }
        },
      }),
    ],
  });
}
