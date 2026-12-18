import { defineExtension, defineTool, section } from "@earendil-works/pi-durable";
import { arr, bool, map, obj, opt, str, unknown } from "@earendil-works/pi-schema";
import type { McpManager } from "../mcp/manager.ts";

function errorResult(message: string) {
  return { isError: true as const, output: [{ type: "text" as const, text: message }] };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function renderContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return content === undefined ? "" : JSON.stringify(content);
  const parts: string[] = [];
  for (const part of content) {
    if (typeof part === "string") {
      parts.push(part);
      continue;
    }
    if (part !== null && typeof part === "object") {
      const typed = part as { type?: unknown; text?: unknown; mimeType?: unknown };
      if (typed.type === "text" && typeof typed.text === "string") {
        parts.push(typed.text);
        continue;
      }
      if (typed.type === "image") {
        parts.push(`[image ${typeof typed.mimeType === "string" ? typed.mimeType : "unknown"}]`);
        continue;
      }
    }
    parts.push("[non-text content]");
  }
  return parts.join("\n");
}

function renderStatuses(manager: McpManager): string {
  const statuses = manager.getStatuses();
  if (statuses.length === 0) {
    const loadError = manager.getLoadError();
    return loadError ? `No MCP servers are configured. Config error: ${loadError}` : "No MCP servers are configured.";
  }
  const lines = statuses.map((status) => {
    const state = status.enabled ? (status.connected ? `connected, ${status.toolCount} tools` : "configured") : "disabled";
    const description = status.description ? ` — ${status.description}` : "";
    const error = status.error ? ` (error: ${status.error})` : "";
    return `- ${status.name} [${status.transport}] ${state}${description}${error}`;
  });
  const loadError = manager.getLoadError();
  if (loadError) lines.push(`- config error: ${loadError}`);
  return lines.join("\n");
}

export function createMcpExtension(manager: McpManager) {
  return defineExtension({
    name: "nova-mcp",
    sections: [
      section("mcp", () => {
        const guidance = [
          "You can use tools exposed by configured MCP servers.",
          "Call mcp_tools(server) to see a server's tools before calling one, and pass mcp_call arguments as a JSON object string.",
          "MCP tools may reach outside the workspace; prefer read-only tools unless the user asked for a change.",
        ].join(" ");
        return `${guidance}\n\nConfigured servers:\n${renderStatuses(manager)}`;
      }),
    ],
    tools: [
      defineTool({
        name: "mcp_servers",
        description: "List configured MCP servers with transport, enabled/connected state, tool count, and any error.",
        parameters: obj({}),
        execute: async () => {
          const statuses = manager.getStatuses();
          const loadError = manager.getLoadError();
          const payload = { servers: statuses, ...(loadError !== undefined ? { loadError } : {}) };
          return {
            output: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
            details: { count: statuses.length },
          };
        },
      }),
      defineTool({
        name: "mcp_tools",
        description: "List the tools a configured MCP server exposes, with descriptions. Always call this before mcp_call.",
        parameters: obj({
          server: str({ description: "MCP server name from mcp_servers().", minLength: 1 }),
        }),
        structuredOutputSchema: obj({
          tools: arr(
            obj({
              name: str(),
              description: opt(str()),
            }),
          ),
        }),
        execute: async (args) => {
          try {
            const tools = await manager.listTools(args.server);
            if (tools.length === 0) {
              return {
                output: [{ type: "text", text: `MCP server "${args.server}" exposes no tools.` }],
                structuredOutput: { tools: [] },
                details: { server: args.server, count: 0 },
              };
            }
            const lines = tools.map((tool) => `- ${tool.name}: ${tool.description ?? "(no description)"}`);
            return {
              output: [{ type: "text", text: `Tools on "${args.server}":\n${lines.join("\n")}` }],
              structuredOutput: {
                tools: tools.map((tool) => ({
                  name: tool.name,
                  ...(tool.description !== undefined ? { description: tool.description } : {}),
                })),
              },
              details: { server: args.server, count: tools.length },
            };
          } catch (error) {
            return errorResult(`Could not list tools for "${args.server}": ${messageOf(error)}`);
          }
        },
      }),
      defineTool({
        name: "mcp_call",
        description:
          "Call a tool on a configured MCP server. Pass arguments as a JSON object; arguments_json is still accepted for compatibility. Use {} when the tool takes no arguments.",
        parameters: obj({
          server: str({ description: "MCP server name from mcp_servers().", minLength: 1 }),
          tool: str({ description: "Tool name from mcp_tools(server).", minLength: 1 }),
          arguments: opt(map(unknown(), { description: "Tool arguments as a JSON object. Preferred from code mode." })),
          arguments_json: opt(str({ description: "A JSON object string with the tool arguments, or an empty string when there are none." })),
        }),
        structuredOutputSchema: obj({
          text: str(),
          isError: bool(),
        }),
        execute: async (args) => {
          let parsed: unknown;
          if (args.arguments !== undefined) {
            parsed = args.arguments;
          } else {
            const raw = args.arguments_json?.trim() ?? "";
            try {
              parsed = raw.length === 0 ? {} : JSON.parse(raw) as unknown;
            } catch (error) {
              return errorResult(`arguments_json is not valid JSON: ${messageOf(error)}`);
            }
          }
          if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
            return errorResult("MCP tool arguments must be a JSON object, not an array or scalar.");
          }
          try {
            const result = await manager.callTool(args.server, args.tool, parsed as Record<string, unknown>);
            let text = renderContent(result.content);
            if (text.trim().length === 0 && result.raw !== null && typeof result.raw === "object") {
              const structured = (result.raw as { structuredContent?: unknown }).structuredContent;
              if (structured !== undefined) text = JSON.stringify(structured, null, 2);
            }
            if (text.trim().length === 0) text = "(MCP tool returned no content.)";
            if (result.isError) text = `MCP tool reported an error:\n${text}`;
            return {
              ...(result.isError ? { isError: true as const } : {}),
              output: [{ type: "text" as const, text }],
              structuredOutput: { text, isError: result.isError },
              details: { server: args.server, tool: args.tool, isError: result.isError },
            };
          } catch (error) {
            return errorResult(`MCP call failed: ${messageOf(error)}`);
          }
        },
      }),
    ],
  });
}
