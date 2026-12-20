import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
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
import {
  completeMcpSignIn,
  createMcpAuthProvider,
  listenForLoopbackSignIn,
  McpOAuthAuthorizationRequiredError,
  responseFromRedirectUrl,
  startMcpSignIn,
  type McpLoopbackCallback,
  type McpOAuthSettings,
  type OAuthChallenge,
  type McpAuthorizationResponse,
} from "@earendil-works/pi-mcp/oauth";
import { McpAuthRequiredError } from "@earendil-works/pi-mcp";
import { NotFoundError } from "../errors.ts";
import { FileOAuthStore } from "./oauth-store.ts";

export type McpServerStatus = {
  name: string;
  transport: "stdio" | "http";
  enabled: boolean;
  connected: boolean;
  toolCount: number;
  error?: string;
  description?: string;
  lastConnectedAt?: number;
  /** True when the server rejected the request and a browser sign-in is needed. */
  needsSignIn?: boolean;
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
  needsSignIn?: boolean;
  challenge?: OAuthChallenge;
  oauth?: FileOAuthStore;
};

type PendingSignIn = {
  callback: McpLoopbackCallback;
  abort: AbortController;
  done: Promise<void>;
  options: SignInOptions;
  authorization: SignInAuthorization;
  finishing: boolean;
};

type SignInAuthorization = {
  kind: "redirect";
  authorizationUrl: string;
  redirectUrl: string;
  state: string;
  scope?: string;
};

type SignInOptions = {
  serverUrl: string;
  store: FileOAuthStore;
  settings: McpOAuthSettings;
  clientName: string;
  redirectUrl: string;
  challenge?: OAuthChallenge;
};

export type McpSignInStart =
  | { authorized: true }
  | { authorized: false; authorizationUrl: string; redirectUrl: string; state: string };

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
  private readonly oauthDir: string;
  private readonly servers = new Map<string, ServerState>();
  private readonly pendingSignIns = new Map<string, PendingSignIn>();
  private loadError: string | undefined;

  constructor(configPath: string, oauthDir?: string) {
    this.configPath = configPath;
    this.oauthDir = oauthDir ?? `${configPath}.oauth`;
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

  /**
   * Adds or replaces one server in the same `mcpServers` file an operator can
   * edit by hand, then reloads. Used by the Settings → MCP form.
   */
  async saveServer(name: string, entry: Record<string, unknown>): Promise<void> {
    const clean = name.trim();
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(clean)) {
      throw new Error("MCP 服务器名称只能包含字母、数字、横线和下划线（1-64 位）。");
    }
    const config = await this.readConfigObject();
    config.mcpServers[clean] = entry;
    await mkdir(dirname(this.configPath), { recursive: true });
    await writeFile(this.configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
    await this.load();
  }

  async removeServer(name: string): Promise<void> {
    const config = await this.readConfigObject();
    if (!(name in config.mcpServers)) throw new NotFoundError(`Unknown MCP server "${name}"`);
    delete config.mcpServers[name];
    await writeFile(this.configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
    await this.load();
  }

  private async readConfigObject(): Promise<{ mcpServers: Record<string, unknown> }> {
    try {
      const text = (await readFile(this.configPath, "utf8")).replace(/^\uFEFF/, "");
      const parsed = JSON.parse(text) as unknown;
      if (!isRecord(parsed) || !isRecord(parsed.mcpServers)) return { mcpServers: {} };
      return { mcpServers: { ...parsed.mcpServers } };
    } catch (error) {
      if (isMissing(error)) return { mcpServers: {} };
      throw error;
    }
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
          ...(state.needsSignIn === true ? { needsSignIn: true } : {}),
        };
      });
  }

  /** Start (or resume) the browser sign-in of an OAuth-protected HTTP server. */
  async startSignIn(name: string): Promise<McpSignInStart> {
    const state = this.requireServer(name);
    if (!state.enabled) throw new Error(`MCP server "${name}" is disabled.`);
    if (state.configError !== undefined) throw new Error(state.configError);
    if (!state.config || !("url" in state.config)) throw new Error(`MCP server "${name}" is not an HTTP server.`);

    const existing = this.pendingSignIns.get(name);
    if (existing && !existing.finishing) {
      const { authorizationUrl, redirectUrl, state: oauthState } = existing.authorization;
      return { authorized: false, authorizationUrl, redirectUrl, state: oauthState };
    }

    const options = this.signInOptions(state);
    const callback = await listenForLoopbackSignIn({
      serverUrl: options.serverUrl,
      store: options.store,
      settings: options.settings,
    });
    const abort = new AbortController();
    const withRedirect = { ...options, redirectUrl: callback.redirectUrl, signal: abort.signal };
    let start;
    try {
      start = await startMcpSignIn(withRedirect);
    } catch (error) {
      await callback.callback.close().catch(() => undefined);
      throw error;
    }
    if (start.kind === "authorized") {
      await callback.callback.close().catch(() => undefined);
      await this.reconnectAfterSignIn(state);
      return { authorized: true };
    }

    const pending: PendingSignIn = {
      callback,
      abort,
      done: Promise.resolve(),
      options: { ...options, redirectUrl: callback.redirectUrl },
      authorization: start,
      finishing: false,
    };
    this.pendingSignIns.set(name, pending);
    pending.done = this.finishWhenCallbackArrives(state, pending);
    return {
      authorized: false,
      authorizationUrl: start.authorizationUrl,
      redirectUrl: start.redirectUrl,
      state: start.state,
    };
  }

  /** Finish a sign-in with the redirect URL the user pasted from the browser. */
  async completeSignIn(name: string, redirectUrl: string): Promise<void> {
    const state = this.requireServer(name);
    const pending = this.pendingSignIns.get(name);
    if (!pending) {
      // The loopback callback may have finished the same sign-in a moment ago.
      const stored = await this.oauthStoreOf(state).load();
      if (stored?.tokens?.access_token !== undefined) return;
      throw new Error(`No sign-in is pending for MCP server "${name}".`);
    }
    const response = responseFromRedirectUrl(redirectUrl, pending.authorization);
    await this.finishSignIn(state, pending, response);
  }

  /** Forget the stored OAuth credentials of an HTTP server. */
  async signOut(name: string): Promise<void> {
    const state = this.requireServer(name);
    if (!state.config || !("url" in state.config)) throw new Error(`MCP server "${name}" is not an HTTP server.`);
    const pending = this.pendingSignIns.get(name);
    if (pending) {
      pending.finishing = true;
      pending.abort.abort();
      await pending.callback.callback.close().catch(() => undefined);
      this.pendingSignIns.delete(name);
    }
    await this.dropClient(state);
    const store = this.oauthStoreOf(state);
    await store.save({ serverUrl: this.signInOptions(state).serverUrl });
    state.needsSignIn = true;
    state.error = "Needs sign-in.";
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
    for (const pending of this.pendingSignIns.values()) {
      pending.finishing = true;
      pending.abort.abort();
      await pending.callback.callback.close().catch(() => undefined);
    }
    this.pendingSignIns.clear();
    for (const state of this.servers.values()) await this.dropClient(state);
  }

  private requireServer(name: string): ServerState {
    const state = this.servers.get(name);
    if (!state) throw new NotFoundError(`Unknown MCP server "${name}".`);
    return state;
  }

  private httpConfigOf(state: ServerState): McpHttpServerConfig {
    const config = state.config;
    if (!config || !("url" in config)) throw new Error(`MCP server "${state.name}" is not an HTTP server.`);
    return config;
  }

  private oauthStoreOf(state: ServerState): FileOAuthStore {
    state.oauth ??= new FileOAuthStore(this.oauthDir, state.name);
    return state.oauth;
  }

  private signInOptions(state: ServerState): SignInOptions {
    const config = this.httpConfigOf(state);
    const oauth = config.oauth ?? {};
    const settings: McpOAuthSettings = {
      ...(oauth.clientId !== undefined ? { clientId: expandEnv(oauth.clientId) } : {}),
      ...(oauth.clientSecret !== undefined ? { clientSecret: expandEnv(oauth.clientSecret) } : {}),
      ...(oauth.callbackPort !== undefined ? { callbackPort: oauth.callbackPort } : {}),
      ...(oauth.callbackUrl !== undefined ? { callbackUrl: expandEnv(oauth.callbackUrl) } : {}),
      ...(oauth.scope !== undefined ? { scope: oauth.scope } : {}),
      ...(oauth.clientName !== undefined ? { clientName: oauth.clientName } : {}),
      ...(oauth.clientRegistration !== undefined ? { clientRegistration: oauth.clientRegistration } : {}),
      ...(oauth.authServerMetadataUrl !== undefined
        ? { authServerMetadataUrl: new URL(expandEnv(oauth.authServerMetadataUrl)) }
        : {}),
    };
    return {
      serverUrl: expandEnv(config.url),
      store: this.oauthStoreOf(state),
      settings,
      clientName: "nova",
      redirectUrl:
        settings.callbackUrl ??
        (settings.callbackPort !== undefined
          ? `http://127.0.0.1:${settings.callbackPort}/callback`
          : "http://127.0.0.1/callback"),
      ...(state.challenge !== undefined ? { challenge: state.challenge } : {}),
    };
  }

  private async finishWhenCallbackArrives(state: ServerState, pending: PendingSignIn): Promise<void> {
    try {
      const response = await pending.callback.callback.waitForCallback(
        pending.authorization.state,
        new URL(pending.authorization.redirectUrl).pathname,
      );
      await this.finishSignIn(state, pending, response);
    } catch (error) {
      if (!pending.finishing && !(error instanceof Error && error.name === "McpSignInCancelledError")) {
        state.error = this.describeError(state, error);
      }
    }
  }

  private async finishSignIn(
    state: ServerState,
    pending: PendingSignIn,
    response: McpAuthorizationResponse,
  ): Promise<void> {
    if (pending.finishing) return;
    pending.finishing = true;
    try {
      await completeMcpSignIn({ ...pending.options, authorization: pending.authorization, response });
    } finally {
      this.pendingSignIns.delete(state.name);
      await pending.callback.callback.close().catch(() => undefined);
    }
    await this.reconnectAfterSignIn(state);
  }

  private async reconnectAfterSignIn(state: ServerState): Promise<void> {
    state.needsSignIn = false;
    state.challenge = undefined;
    state.error = undefined;
    try {
      await this.connectState(state);
    } catch (error) {
      state.error = this.describeError(state, error);
    }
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
      const transport = this.createTransport(state, config);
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
      if (this.needsSignIn(error)) {
        state.needsSignIn = true;
        state.tools = undefined;
        const message = `MCP server "${state.name}": needs sign-in.`;
        state.error = message;
        throw new Error(message);
      }
      const message = this.describeError(state, error);
      state.error = message;
      state.tools = undefined;
      throw new Error(message);
    }
  }

  private needsSignIn(error: unknown): boolean {
    if (error instanceof McpOAuthAuthorizationRequiredError) return true;
    if (error instanceof McpAuthRequiredError) return true;
    const message = error instanceof Error ? error.message : String(error);
    return /needs sign-in|authorization required|401 unauthorized|invalid_token/i.test(message);
  }

  private createTransport(state: ServerState, config: McpServerConfig): StdioTransport | StreamableHttpTransport {
    if ("url" in config) {
      const http = config as McpHttpServerConfig;
      const headers: Record<string, string> = {};
      for (const [name, value] of Object.entries(http.headers ?? {})) headers[expandEnv(name)] = expandEnv(value);
      const url = expandEnv(http.url);
      // Static-header servers skip OAuth entirely; a server that answered 401 gets the
      // provider after its first sign-in even when the config names no `oauth` block.
      if (http.oauth === undefined && state.needsSignIn !== true) {
        return new StreamableHttpTransport({ url, headers });
      }
      const settings = this.signInOptions(state);
      const authProvider = createMcpAuthProvider({
        serverUrl: url,
        store: settings.store,
        settings: () => settings.settings,
        clientName: "nova",
        onChallenge: (challenge) => {
          state.challenge = challenge;
        },
        redirectUrl: settings.redirectUrl,
      });
      return new StreamableHttpTransport({ url, headers, authProvider });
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
