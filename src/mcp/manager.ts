import { readFile } from "node:fs/promises";
import {
  McpClient,
  StdioTransport,
  StreamableHttpTransport,
  toLlmContent,
  validateMcpServerConfig,
  type LlmContent,
  type McpHttpServerConfig,
  type McpServerConfig,
  type McpStdioServerConfig,
} from "@earendil-works/pi-mcp";
import { NotFoundError } from "../errors.ts";

export type McpServerStatus = {
  name: string;
  transport: "stdio" | "http";
  enabled: boolean;
  connected: boolean;
  toolCount: number;
  error?: string;
  description?: string;
  lastConnectedAt?: number;
};

export type McpToolInfo = {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
};

export type McpCallResult = {
  content: LlmContent[];
  isError: boolean;
  raw: unknown;
};

type ServerState = {
  name: string;
  transport: "stdio" | "http";
  kind?: "stdio" | "http";
  enabled: boolean;
  description?: string;
  timeoutMs: number;
  config?: McpServerConfig;
  configError?: string;
  client?: McpClient;
  tools?: McpToolInfo[];
  error?: string;
  lastConnectedAt?: number;
};

const DEFAULT_TIMEOUT_MS = 60_000;
const MIN_TIMEOUT_MS = 1;
const MAX_TIMEOUT_MS = 600_000;
const ENV_PATTERN = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT";
}

function expandEnv(value: string): string {
  return value.replace(ENV_PATTERN, (_match, name: string) => {
    const resolved = process.env[name];
    if (resolved === undefined) throw new Error(`Missing environment variable "${name}".`);
    return resolved;
  });
}

function tryExpand(value: string): string | undefined {
  try {
    return expandEnv(value);
  } catch {
    return undefined;
  }
}

function sanitizeMessage(message: string, secrets: readonly string[]): string {
  let clean = message;
  for (const secret of secrets) {
    if (secret.length >= 3) clean = clean.split(secret).join("[redacted]");
  }
  clean = clean
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, "$1[redacted]")
    .replace(/([?&](?:token|key|secret|password|api_key)=)[^&\s]+/gi, "$1[redacted]")
    .replace(/\s+/g, " ")
    .trim();
  return clean.length > 400 ? `${clean.slice(0, 397)}...` : clean;
}

function normalizeEntry(value: unknown): unknown {
  if (!isRecord(value)) return value;
  const copy: Record<string, unknown> = { ...value };
  for (const key of ["args", "env", "cwd", "headers", "description", "timeout", "enabled", "protocol", "oauth", "type", "command", "url"]) {
    if (copy[key] === null) delete copy[key];
  }
  return copy;
}

function timeoutMsFrom(entry: Record<string, unknown>): number {
  const seconds = typeof entry.timeout === "number" && Number.isFinite(entry.timeout) && entry.timeout > 0 ? entry.timeout : undefined;
  const milliseconds = Math.round((seconds ?? DEFAULT_TIMEOUT_MS / 1_000) * 1_000);
  return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, milliseconds));
}

export class McpManager {
  private readonly configPath: string;
  private readonly servers = new Map<string, ServerState>();
  private loadError: string | undefined;

  constructor(configPath: string) {
    this.configPath = configPath;
  }

  async load(): Promise<void> {
    await this.close();
    this.servers.clear();
    this.loadError = undefined;

    let text: string;
    try {
      text = (await readFile(this.configPath, "utf8")).replace(/^\uFEFF/, "");
    } catch (error) {
      if (isMissing(error)) return;
      throw error;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch (error) {
      this.loadError = `Invalid MCP config JSON: ${error instanceof Error ? error.message : String(error)}`;
      console.warn(`[nova] ${this.loadError}`);
      return;
    }
    if (!isRecord(parsed) || !isRecord(parsed.mcpServers)) {
      this.loadError = 'MCP config must be an object with an "mcpServers" object.';
      console.warn(`[nova] ${this.loadError}`);
      return;
    }

    for (const [name, rawValue] of Object.entries(parsed.mcpServers)) {
      const raw = normalizeEntry(rawValue);
      const validated = validateMcpServerConfig(name, raw);
      const entry = isRecord(raw) ? raw : {};
      const transport: "stdio" | "http" =
        validated.kind === "http" ? "http" : validated.kind === "stdio" ? "stdio" : typeof entry.url === "string" ? "http" : "stdio";
      const state: ServerState = {
        name,
        transport,
        enabled: entry.enabled !== false,
        description: typeof entry.description === "string" ? entry.description : undefined,
        timeoutMs: timeoutMsFrom(entry),
      };
      if (validated.kind === "invalid") {
        state.configError = validated.error;
        state.error = validated.error;
      } else {
        state.kind = validated.kind;
        state.config = validated.config;
      }
      this.servers.set(name, state);
    }
  }

  getLoadError(): string | undefined {
    return this.loadError;
  }

  async connect(name?: string): Promise<void> {
    if (name !== undefined) {
      await this.connectState(this.requireServer(name));
      return;
    }
    const errors: string[] = [];
    for (const state of this.servers.values()) {
      if (!state.enabled || state.configError !== undefined) continue;
      try {
        await this.connectState(state);
      } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error));
      }
    }
    if (errors.length > 0) throw new Error(errors.join("; "));
  }

  async disconnect(name?: string): Promise<void> {
    if (name !== undefined) {
      await this.dropClient(this.requireServer(name));
      return;
    }
    for (const state of this.servers.values()) await this.dropClient(state);
  }

  getStatuses(): McpServerStatus[] {
    return [...this.servers.values()]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((state) => {
        const connected = state.client?.connectionState === "connected";
        return {
          name: state.name,
          transport: state.transport,
          enabled: state.enabled,
          connected,
          toolCount: state.tools?.length ?? 0,
          ...(state.error !== undefined ? { error: state.error } : {}),
          ...(state.description !== undefined ? { description: state.description } : {}),
          ...(state.lastConnectedAt !== undefined ? { lastConnectedAt: state.lastConnectedAt } : {}),
        };
      });
  }

  async listTools(server: string): Promise<McpToolInfo[]> {
    const state = this.requireServer(server);
    if (state.client?.connectionState !== "connected") await this.connectState(state);
    const client = state.client;
    if (!client) throw new Error(`MCP server "${server}" is not connected.`);
    if (state.tools === undefined) {
      try {
        const tools = await client.listTools({ timeoutMs: state.timeoutMs });
        state.tools = tools.map((tool) => ({
          name: tool.name,
          ...(tool.description !== undefined ? { description: tool.description } : {}),
          inputSchema: tool.inputSchema,
        }));
      } catch (error) {
        const message = this.describeError(state, error);
        state.error = message;
        throw new Error(message);
      }
    }
    return state.tools.map((tool) => ({ ...tool, inputSchema: { ...tool.inputSchema } }));
  }

  async callTool(server: string, tool: string, args: Record<string, unknown>): Promise<McpCallResult> {
    const state = this.requireServer(server);
    if (state.client?.connectionState !== "connected") await this.connectState(state);
    const client = state.client;
    if (!client) throw new Error(`MCP server "${server}" is not connected.`);
    try {
      const raw = await client.callTool(tool, args, { timeoutMs: state.timeoutMs });
      return {
        content: toLlmContent(raw),
        isError: raw.isError === true,
        raw,
      };
    } catch (error) {
      const message = this.describeError(state, error);
      state.error = message;
      throw new Error(message);
    }
  }

  async close(): Promise<void> {
    for (const state of this.servers.values()) await this.dropClient(state);
  }

  private requireServer(name: string): ServerState {
    const state = this.servers.get(name);
    if (!state) throw new NotFoundError(`Unknown MCP server "${name}".`);
    return state;
  }

  private async connectState(state: ServerState): Promise<void> {
    if (!state.enabled) throw new Error(`MCP server "${state.name}" is disabled.`);
    if (state.configError !== undefined) throw new Error(state.configError);
    if (state.client?.connectionState === "connected") return;
    if (state.client) await this.dropClient(state);
    const config = state.config;
    if (!config) throw new Error(`MCP server "${state.name}" is not configured.`);

    state.error = undefined;
    let client: McpClient | undefined;
    try {
      const transport = this.createTransport(config);
      client = new McpClient({
        name: "nova",
        version: "0.1.0",
        requestTimeoutMs: state.timeoutMs,
        ...(config.protocol !== undefined ? { protocol: config.protocol } : {}),
      });
      await client.connect(transport);
      const tools = await client.listTools({ timeoutMs: state.timeoutMs });
      state.client = client;
      state.tools = tools.map((tool) => ({
        name: tool.name,
        ...(tool.description !== undefined ? { description: tool.description } : {}),
        inputSchema: tool.inputSchema,
      }));
      state.lastConnectedAt = Date.now();
      state.error = undefined;
    } catch (error) {
      if (client) await client.close().catch(() => undefined);
      const message = this.describeError(state, error);
      state.error = message;
      state.tools = undefined;
      throw new Error(message);
    }
  }

  private createTransport(config: McpServerConfig): StdioTransport | StreamableHttpTransport {
    if ("url" in config) {
      const http = config as McpHttpServerConfig;
      const headers: Record<string, string> = {};
      for (const [name, value] of Object.entries(http.headers ?? {})) headers[expandEnv(name)] = expandEnv(value);
      return new StreamableHttpTransport({ url: expandEnv(http.url), headers });
    }
    const stdio = config as McpStdioServerConfig;
    const env: Record<string, string> = {};
    for (const [name, value] of Object.entries(stdio.env ?? {})) env[expandEnv(name)] = expandEnv(value);
    return new StdioTransport({
      command: expandEnv(stdio.command),
      args: (stdio.args ?? []).map((arg) => expandEnv(arg)),
      env,
      ...(stdio.cwd !== undefined ? { cwd: expandEnv(stdio.cwd) } : {}),
    });
  }

  private async dropClient(state: ServerState): Promise<void> {
    const client = state.client;
    state.client = undefined;
    state.tools = undefined;
    if (client) await client.close().catch(() => undefined);
  }

  private describeError(state: ServerState, error: unknown): string {
    const raw = error instanceof Error ? error.message : String(error);
    return sanitizeMessage(`MCP server "${state.name}": ${raw}`, this.secretsOf(state));
  }

  private secretsOf(state: ServerState): string[] {
    const secrets = new Set<string>();
    const config = state.config;
    if (config) {
      if ("env" in config) {
        for (const value of Object.values(config.env ?? {})) {
          const expanded = tryExpand(value);
          if (expanded !== undefined && expanded.length >= 3) secrets.add(expanded);
        }
      }
      if ("headers" in config) {
        for (const value of Object.values(config.headers ?? {})) {
          const expanded = tryExpand(value);
          if (expanded !== undefined && expanded.length >= 3) secrets.add(expanded);
        }
      }
      const serialized = JSON.stringify(config);
      for (const match of serialized.matchAll(ENV_PATTERN)) {
        const name = match[1];
        const value = name !== undefined ? process.env[name] : undefined;
        if (value !== undefined && value.length >= 3) secrets.add(value);
      }
    }
    return [...secrets];
  }
}
