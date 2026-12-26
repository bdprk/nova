import { createReadStream, statSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createGzip } from "node:zlib";
import { extname, join, resolve } from "node:path";
import type { AgentHost } from "./host.ts";
import { NotFoundError } from "./errors.ts";
import { HttpError, sendJson } from "./http.ts";
import { AuthService, AuthError } from "./auth/service.ts";
import { HostRegistry } from "./host-registry.ts";
import { handleAuthRoutes, authErrorToHttp, type AuthContext } from "./auth/routes.ts";
import { parseCookies, SESSION_COOKIE, CSRF_HEADER } from "./auth/session.ts";
import { AuthStore } from "./auth/store.ts";
import { readModelConfig } from "./auth/model-config.ts";
import { effectiveMemoryConfig, readMemoryConfig } from "./auth/memory-config.ts";
import { CSRF_COOKIE } from "./auth/csrf.ts";
import { ShardScheduler } from "./scheduler.ts";
import { ModelNotConfiguredError } from "./models.ts";
import { loadConfig, type NovaConfig } from "./config.ts";
import { WorkspaceNotFoundError, WorkspacePathError } from "./workspace/paths.ts";
import { ROUTE_MODULES, runFirstMatch } from "./routes/index.ts";

const WEB_DIR = resolve(import.meta.dirname, "..", "web");

/**
 * Parse the request URL without ever throwing.
 *
 * `new URL` rejects a malformed request target (`GET http://[ HTTP/1.1`) or a
 * malformed Host header, and this handler is async: an escaping throw becomes
 * an unhandled rejection, which by default terminates the process. One
 * unauthenticated packet would then take every account down, so the parse is
 * answered with a 400 instead.
 */
export function parseRequestUrl(raw: string | undefined, hostHeader: string | undefined, fallback: string): URL | null {
  try {
    return new URL(raw ?? "/", `http://${hostHeader ?? fallback}`);
  } catch {
    return null;
  }
}

function serveStatic(req: IncomingMessage, res: ServerResponse, pathname: string): boolean {
  const files: Record<string, string> = {
    "/": "index.html",
    "/index.html": "index.html",
    "/app.js": "app.js",
    "/ux-enhancements.js": "ux-enhancements.js",
    "/bot-faces.js": "bot-faces.js",
    "/brand.svg": "brand.svg",
    "/nova-bot.svg": "nova-bot.svg",
    "/styles.css": "styles.css",
    "/favicon.svg": "favicon.svg",
    "/icon.png": "icon.png",
    "/manifest.webmanifest": "manifest.webmanifest",
    "/sw.js": "sw.js",
  };
  let file = files[pathname];
  if (!file && pathname.startsWith("/fonts/")) {
    const name = pathname.slice("/fonts/".length);
    if (!/^[A-Za-z0-9._-]+\.(woff2|txt)$/.test(name)) {
      res.writeHead(404).end("Not found");
      return true;
    }
    file = `fonts/${name}`;
  }
  if (!file) return false;
  const target = join(WEB_DIR, file);
  let info: ReturnType<typeof statSync>;
  try {
    info = statSync(target);
  } catch {
    res.writeHead(404).end("Not found");
    return true;
  }
  if (!info.isFile()) {
    res.writeHead(404).end("Not found");
    return true;
  }
  const etag = `W/"${info.size.toString(16)}-${Math.floor(info.mtimeMs).toString(16)}"`;
  const ifNoneMatch = req.headers["if-none-match"];
  if (typeof ifNoneMatch === "string" && ifNoneMatch.split(",").some((tag) => tag.trim() === etag)) {
    res.writeHead(304, { etag, "cache-control": "no-cache" });
    res.end();
    return true;
  }
  const mime: Record<string, string> = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".svg": "image/svg+xml",
    ".webmanifest": "application/manifest+json",
    ".woff2": "font/woff2",
    ".txt": "text/plain; charset=utf-8",
  };
  const type = mime[extname(target)] ?? "application/octet-stream";
  const compressible = /^(?:text\/|application\/(?:javascript|json|manifest\+json)|image\/svg)/.test(type);
  const acceptsGzip = /\bgzip\b/.test(String(req.headers["accept-encoding"] ?? ""));
  if (compressible && acceptsGzip) {
    // The app shell is ~500 KB of JavaScript and CSS; gzip cuts the first load
    // (and every revalidated reload) by roughly 70% on a remote VPS.
    res.writeHead(200, {
      "content-type": type,
      "cache-control": "no-cache",
      etag,
      vary: "accept-encoding",
      "content-encoding": "gzip",
    });
    pipeFile(target, res, true);
    return true;
  }
  res.writeHead(200, {
    "content-type": type,
    "cache-control": "no-cache",
    etag,
    vary: "accept-encoding",
    "content-length": info.size,
  });
  pipeFile(target, res, false);
  return true;
}

/**
 * Stream a static file, tearing the read down if the file vanishes or the
 * client disconnects. An unhandled stream error would take the process down.
 */
function pipeFile(target: string, res: ServerResponse, gzip: boolean): void {
  const stream = createReadStream(target);
  stream.on("error", () => {
    stream.destroy();
    res.destroy();
  });
  res.on("close", () => stream.destroy());
  if (gzip) {
    stream.pipe(createGzip()).pipe(res);
  } else {
    stream.pipe(res);
  }
}

/**
 * The account-scoped surface: every `/api/*` route below `/api/health`.
 *
 * The route bodies live in `routes/`; this function only resolves the account
 * host and hands the parsed request to the first module that claims it. A
 * module that matches ends the response itself; the fall-through 404 is the
 * only thing left here.
 */
async function handleApi(
  host: AgentHost,
  config: NovaConfig,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
): Promise<void> {
  const request = { req, res, url, method: req.method ?? "GET", path: url.pathname };
  const answered = await runFirstMatch(ROUTE_MODULES, request, { host, config });
  if (!answered) throw new HttpError(404, "Unknown API route");
}

export type NovaServer = {
  registry: HostRegistry;
  scheduler: ShardScheduler;
  auth: AuthService;
  server: import("node:http").Server;
};

/**
 * Boots the multi-account server.
 *
 * There is no global host any more: every request resolves a session to an
 * account, and that account's `AgentHost` is opened from its own shard. The
 * only shared state is `auth.sqlite`, which holds identity and nothing else.
 */
export async function startServer(config: NovaConfig): Promise<NovaServer> {
  const store = AuthStore.open(config.dataDir);
  const registry = new HostRegistry(config, {
    resolveUserConfig: (userId, shardConfig) => {
      const storedMemory = readMemoryConfig(store);
      const memory = storedMemory ? effectiveMemoryConfig(shardConfig, storedMemory) : undefined;
      const withMemory = memory
        ? {
            ...shardConfig,
            memoryVectors: memory.vectors,
            memoryRanking: memory.ranking,
            memoryRerank: memory.rerank,
            embeddingBaseUrl: memory.embeddingBaseUrl,
            embeddingApiKey: memory.embeddingApiKey,
            embeddingModel: memory.embeddingModel,
            embeddingDim: memory.embeddingDim,
            rerankBaseUrl: memory.rerankBaseUrl,
            rerankApiKey: memory.rerankApiKey,
            rerankModel: memory.rerankModel,
            rerankTimeoutMs: memory.rerankTimeoutMs,
            rerankCandidates: memory.rerankCandidates,
          }
        : shardConfig;
      const userModel = readModelConfig(store, userId);
      if (!userModel) return withMemory;
      return {
        ...withMemory,
        providerId: userModel.provider,
        modelId: userModel.model,
        baseUrl: userModel.baseUrl,
        apiKey: userModel.apiKey,
        modelWire: userModel.wire,
      };
    },
  });
  const auth = new AuthService({ store, registry, config });
  const authContext: AuthContext = { service: auth, trustProxy: config.trustProxy };

  const server = createServer(async (req, res) => {
    const url = parseRequestUrl(req.url, req.headers.host, `${config.host}:${config.port}`);
    if (!url) {
      // Malformed request target or Host header: reject without a body so a
      // broken client cannot wedge the connection, and never throw here.
      res.writeHead(400, { "cache-control": "no-store", "content-length": 0 });
      res.end();
      return;
    }
    try {
      if (req.method === "GET" && !url.pathname.startsWith("/api/") && serveStatic(req, res, url.pathname)) return;

      if (url.pathname.startsWith("/api/")) {
        const cookies = parseCookies(req.headers.cookie);
        const principal = auth.authenticate(cookies.get(SESSION_COOKIE));

        // The CSRF gate runs before any module, auth routes included: a browser
        // can post a form to /api/auth/logout or /api/admin/* cross-site, and
        // those are exactly the routes that used to be dispatched first. Login
        // and register are exempt because no session exists yet to bind a token.
        const mutating = req.method !== undefined && !["GET", "HEAD", "OPTIONS"].includes(req.method);
        const csrfExempt = url.pathname === "/api/auth/login" || url.pathname === "/api/auth/register";
        if (mutating && principal && !csrfExempt) {
          const csrfHeader = req.headers[CSRF_HEADER];
          const headerValue = Array.isArray(csrfHeader) ? csrfHeader[0] : csrfHeader;
          if (!auth.checkCsrf(principal, cookies.get(CSRF_COOKIE), headerValue)) {
            sendJson(res, 403, { error: "missing or invalid CSRF token" });
            return;
          }
        }

        if (await handleAuthRoutes(authContext, principal, req, res, url)) return;

        if (url.pathname === "/api/health" && req.method === "GET") {
          sendJson(res, 200, { ok: true, name: "nova", accounts: store.countUsers(), openHosts: registry.size() });
          return;
        }

        if (!principal) {
          sendJson(res, 401, { error: "not signed in" });
          return;
        }

        const host = await registry.acquire(principal.user.id);
        await handleApi(host, registry.configFor(principal.user.id), req, res, url);
        return;
      }

      sendJson(res, 404, { error: "Not found" });
    } catch (error) {
      if (res.headersSent) {
        res.end();
        return;
      }
      if (error instanceof AuthError) {
        const mapped = authErrorToHttp(error);
        sendJson(res, mapped.status, { error: mapped.message });
      } else if (error instanceof NotFoundError) {
        sendJson(res, 404, { error: error.message });
      } else if (error instanceof WorkspaceNotFoundError) {
        sendJson(res, 404, { error: error.message });
      } else if (error instanceof WorkspacePathError) {
        // A traversal attempt is a bad request, not a server fault, and its
        // message is already safe to show.
        sendJson(res, 400, { error: error.message });
      } else if (error instanceof HttpError) {
        sendJson(res, error.status, { error: error.message });
      } else if (error instanceof ModelNotConfiguredError) {
        // A fresh install with no key is a setup state, not a bug: answer 503
        // and tell the client to open the model setup panel.
        sendJson(res, 503, { error: error.message, code: "model_not_configured" });
      } else {
        console.error("[nova] request failed", error);
        sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) });
      }
    }
  });

  // Node's 300 s request timeout covers *receiving* a request, not streaming
  // a response, so SSE streams are unaffected; zeroing it only invited
  // slow-body clients that drip a request forever.
  server.requestTimeout = 300_000;
  server.headersTimeout = 60_000;
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(config.port, config.host, () => {
      server.off("error", rejectListen);
      resolveListen();
    });
  });

  console.log(`[nova] listening on http://${config.host}:${config.port}`);
  console.log(`[nova] accounts ${store.countUsers()} · open shards ${registry.size()}`);
  console.log(`[nova] identity ${store.path}`);
  console.log(`[nova] shards ${join(config.dataDir, "users")}`);

  // Reminders and routines live in shards that are usually closed. The
  // scheduler wakes a shard when its persisted sleep comes due.
  const scheduler = new ShardScheduler(config, registry, { intervalMs: config.schedulerIntervalMs });
  scheduler.start();

  return { registry, scheduler, auth, server };
}

if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, "/")}` || process.argv[1]?.endsWith("server.ts")) {
  const config = loadConfig();
  const { registry, scheduler, auth, server } = await startServer(config);
  let closing = false;
  const shutdown = async (signal: string) => {
    if (closing) return;
    closing = true;
    console.log(`[nova] ${signal}, shutting down`);
    await scheduler.stop();
    server.closeAllConnections?.();
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    await registry.closeAll();
    auth.store.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}
