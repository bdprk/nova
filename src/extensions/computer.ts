import { createHash } from "node:crypto";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { obj, opt, str } from "@earendil-works/pi-schema";
import { assertAllowedUrl } from "../net/ssrf.ts";
import type { SandboxManager } from "../sandbox/manager.ts";
import type { SandboxProvider } from "../sandbox/types.ts";
import { approvalGate } from "./approval.ts";
import type { SandboxPolicy } from "./sandbox.ts";

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function sanitizeRelativeWorkspacePath(raw: string): string {
  const cleaned = raw.trim().replace(/\\/g, "/").replace(/^\/+/, "");
  if (!cleaned || cleaned.split("/").some((seg) => seg === "..")) {
    throw new Error(`Invalid workspace-relative path: ${raw}`);
  }
  return cleaned;
}

/**
 * Container-backed browser and document tools. Both run inside the bot's
 * isolated sandbox container (Chromium headless / pandoc / LibreOffice),
 * never on the host control plane, and go through policy + approval gates.
 */
export function createComputerExtension(
  manager: SandboxManager,
  policy: SandboxPolicy,
  options?: {
    allowPrivateFetch?: boolean;
    resolveProvider?: (conversationId?: string) => Promise<SandboxProvider>;
  },
) {
  const allowPrivateFetch = options?.allowPrivateFetch ?? false;
  const resolveTarget = async (conversationId?: string): Promise<Pick<SandboxProvider, "status" | "run">> => {
    if (options?.resolveProvider) return options.resolveProvider(conversationId);
    return manager;
  };

  return defineExtension({
    name: "nova-computer",
    tools: [
      defineTool({
        name: "browser_open",
        description:
          "Open a web page inside the bot's isolated container using headless Chromium, optionally capture a PNG screenshot into the workspace, and return page text.",
        parameters: obj({
          url: str({ description: "Absolute http(s) URL to open.", minLength: 1 }),
          screenshot_path: opt(
            str({ description: "Optional workspace-relative path to save a PNG screenshot (e.g. screenshots/page.png)." }),
          ),
        }),
        execute: async (args, api, context) => {
          const target = await resolveTarget(api.conversationId ? String(api.conversationId) : undefined);
          const status = target.status();
          if (!status.available || status.mode !== "docker") {
            return {
              isError: true,
              output: [
                {
                  type: "text",
                  text: "browser_open requires the persistent Docker sandbox (NOVA_SANDBOX=docker with nova-agent:latest).",
                },
              ],
            };
          }

          let parsed: URL;
          try {
            parsed = new URL(args.url);
            await assertAllowedUrl(parsed, allowPrivateFetch);
          } catch (error) {
            return {
              isError: true,
              output: [{ type: "text", text: `Blocked URL: ${error instanceof Error ? error.message : String(error)}` }],
            };
          }

          const decision = policy.evaluate({ tool: "browser_open", command: parsed.toString() });
          if (decision.action === "deny") {
            return {
              isError: true,
              output: [{ type: "text", text: `Denied by policy: ${decision.reason ?? "browser_open denied"}` }],
            };
          }
          if (decision.action === "ask" || decision.action === "default") {
            const gate = await approvalGate(api, context, {
              tool: "browser_open",
              summary: `Open ${parsed.toString()} in container browser`,
              arguments: { url: parsed.toString() },
              scope: `browser-${createHash("sha256").update(parsed.toString()).digest("hex").slice(0, 12)}`,
            });
            if (gate.kind === "park") return gate.park as never;
            if (gate.kind !== "allowed") {
              return { isError: true, output: [{ type: "text", text: gate.message }] };
            }
          }

          const shotRel = args.screenshot_path ? sanitizeRelativeWorkspacePath(args.screenshot_path) : undefined;
          const parts = [
            shotRel ? `mkdir -p "$(dirname ${shellQuote(shotRel)})"` : "",
            shotRel
              ? `chromium --headless=new --no-sandbox --disable-gpu --disable-dev-shm-usage --screenshot=${shellQuote(shotRel)} --window-size=1280,800 ${shellQuote(parsed.toString())}`
              : "",
            `chromium --headless=new --no-sandbox --disable-gpu --disable-dev-shm-usage --dump-dom ${shellQuote(parsed.toString())} | head -c 20000`,
          ].filter(Boolean);

          const result = await target.run({ command: parts.join(" && "), timeoutMs: 45_000 });
          if (result.exitCode !== 0) {
            return {
              isError: true,
              output: [{ type: "text", text: `browser_open failed (exit ${result.exitCode}): ${result.stderr}` }],
            };
          }
          return {
            output: [
              {
                type: "text",
                text: [
                  `Opened: ${parsed.toString()}`,
                  ...(shotRel ? [`Screenshot saved: ${shotRel}`] : []),
                  "",
                  result.stdout.slice(0, 8000),
                ].join("\n"),
              },
            ],
            details: { url: parsed.toString(), screenshot: shotRel ?? null, sandboxId: result.sandboxId ?? null },
          };
        },
      }),

      defineTool({
        name: "document_convert",
        description:
          "Convert a workspace document (Markdown, DOCX, XLSX, PPTX, HTML) to PDF, DOCX, or HTML inside the bot's isolated container using pandoc or LibreOffice headless.",
        parameters: obj({
          input_path: str({ description: "Workspace-relative source file path.", minLength: 1 }),
          output_format: str({ description: "Target format: pdf, docx, or html.", minLength: 2 }),
          output_path: opt(str({ description: "Optional workspace-relative output file path." })),
        }),
        execute: async (args, api, context) => {
          const target = await resolveTarget(api.conversationId ? String(api.conversationId) : undefined);
          const status = target.status();
          if (!status.available || status.mode !== "docker") {
            return {
              isError: true,
              output: [
                {
                  type: "text",
                  text: "document_convert requires the persistent Docker sandbox (NOVA_SANDBOX=docker with nova-agent:latest).",
                },
              ],
            };
          }

          const fmt = args.output_format.trim().toLowerCase();
          if (!["pdf", "docx", "html"].includes(fmt)) {
            return { isError: true, output: [{ type: "text", text: "output_format must be pdf, docx, or html." }] };
          }

          let inputRel: string;
          let outputRel: string;
          try {
            inputRel = sanitizeRelativeWorkspacePath(args.input_path);
            outputRel = args.output_path
              ? sanitizeRelativeWorkspacePath(args.output_path)
              : inputRel.replace(/\.[^.]+$/, "") + `.${fmt}`;
          } catch (error) {
            return {
              isError: true,
              output: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
            };
          }

          const commandDesc = `convert ${inputRel} -> ${outputRel}`;
          const decision = policy.evaluate({ tool: "document_convert", command: commandDesc });
          if (decision.action === "deny") {
            return {
              isError: true,
              output: [{ type: "text", text: `Denied by policy: ${decision.reason ?? "document_convert denied"}` }],
            };
          }
          if (decision.action === "ask" || decision.action === "default") {
            const gate = await approvalGate(api, context, {
              tool: "document_convert",
              summary: `Convert ${inputRel} to ${fmt}`,
              arguments: { input_path: inputRel, output_format: fmt, output_path: outputRel },
              scope: `doc-${createHash("sha256").update(commandDesc).digest("hex").slice(0, 12)}`,
            });
            if (gate.kind === "park") return gate.park as never;
            if (gate.kind !== "allowed") {
              return { isError: true, output: [{ type: "text", text: gate.message }] };
            }
          }

          const isMarkdown = inputRel.toLowerCase().endsWith(".md");
          const outDir = `$(dirname ${shellQuote(outputRel)})`;
          let cmd: string;
          if (isMarkdown && fmt === "pdf") {
            // LibreOffice cannot directly convert Markdown; render via pandoc -> HTML -> LibreOffice PDF.
            cmd = `mkdir -p "${outDir}" && TMPHTML="/tmp/nova-doc-$$.html" && pandoc ${shellQuote(inputRel)} -s -o "$TMPHTML" && libreoffice --headless --convert-to pdf --outdir /tmp "$TMPHTML" && mv "/tmp/nova-doc-$$.pdf" ${shellQuote(outputRel)} && rm -f "$TMPHTML"`;
          } else if (isMarkdown) {
            cmd = `mkdir -p "${outDir}" && pandoc ${shellQuote(inputRel)} -o ${shellQuote(outputRel)}`;
          } else {
            const baseNoExt = inputRel.split("/").pop()!.replace(/\.[^.]+$/, "");
            // The output name comes from a user-chosen file name, so it is
            // quoted: an unquoted "$TMPDIR/${baseNoExt}.${fmt}" breaks on
            // spaces and lets shell metacharacters in the name run.
            cmd = `mkdir -p "${outDir}" && TMPDIR="/tmp/nova-lo-$$" && mkdir -p "$TMPDIR" && libreoffice --headless --convert-to ${shellQuote(fmt)} --outdir "$TMPDIR" ${shellQuote(inputRel)} && mv "$TMPDIR"/${shellQuote(`${baseNoExt}.${fmt}`)} ${shellQuote(outputRel)} && rm -rf "$TMPDIR"`;
          }

          const result = await target.run({ command: cmd, timeoutMs: 60_000 });
          if (result.exitCode !== 0) {
            return {
              isError: true,
              output: [{ type: "text", text: `document_convert failed (exit ${result.exitCode}): ${result.stderr}` }],
            };
          }
          return {
            output: [{ type: "text", text: `Converted ${inputRel} -> ${outputRel}` }],
            details: { input: inputRel, output: outputRel, format: fmt, sandboxId: result.sandboxId ?? null },
          };
        },
      }),
    ],
  });
}
