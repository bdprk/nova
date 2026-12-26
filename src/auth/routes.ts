import type { IncomingMessage, ServerResponse } from "node:http";
import { sendJson, readJson, textField, boolField, HttpError } from "../http.ts";
import { clientIp, serializeCookie, parseCookies, SESSION_COOKIE } from "./session.ts";
import { SESSION_SLIDING_MS } from "./policy.ts";
import { CSRF_COOKIE } from "./csrf.ts";
import { AuthError, publicUser, type AuthService, type Principal } from "./service.ts";
import { validatePassword } from "./policy.ts";
import type { UserRow } from "./store.ts";
import {
  publicModelConfig,
  publicModelProfiles,
  writeModelConfig,
  clearModelConfig,
  readModelConfig,
  parseModelConfigInput,
  upsertModelProfile,
  selectModelProfile,
  deleteModelProfile,
} from "./model-config.ts";
import { probeModel } from "../models.ts";
import { assertAllowedUrl } from "../net/ssrf.ts";
import { readRuntimeSettings, writeRuntimeSettings, runtimeSettingsPath } from "../runtime/settings.ts";
import { effectiveMemoryConfig, publicMemoryConfig, readMemoryConfig, writeMemoryConfig } from "./memory-config.ts";

export type AuthContext = {
  service: AuthService;
  /** Whether to trust X-Forwarded-For; only set behind a known proxy. */
  trustProxy: boolean;
};

function ipOf(req: IncomingMessage, trustProxy: boolean): string {
  return clientIp(req.headers, req.socket.remoteAddress, trustProxy);
}

/**
 * Whether the response's own connection is TLS. `x-forwarded-proto` is only
 * believed when the operator opted into proxy headers, the same rule the
 * throttle keys follow; otherwise a client could flip its own cookie into
 * Secure-only on a plain-HTTP install and break its own login.
 */
function secure(req: IncomingMessage, trustProxy: boolean): boolean {
  if (trustProxy) {
    const proto = req.headers["x-forwarded-proto"];
    const value = Array.isArray(proto) ? proto[0] : proto;
    if (value === "https") return true;
  }
  return Boolean((req.socket as { encrypted?: boolean }).encrypted);
}

function setSessionCookies(
  res: ServerResponse,
  req: IncomingMessage,
  trustProxy: boolean,
  token: string,
  csrf: string,
): void {
  const isSecure = secure(req, trustProxy);
  const maxAge = Math.floor(SESSION_SLIDING_MS / 1_000);
  res.setHeader("set-cookie", [
    serializeCookie(SESSION_COOKIE, token, { maxAgeSeconds: maxAge, secure: isSecure }),
    // Not HttpOnly: the page must echo it back in the CSRF header.
    serializeCookie(CSRF_COOKIE, csrf, { maxAgeSeconds: maxAge, secure: isSecure }),
  ]);
}

function clearSessionCookies(res: ServerResponse, req: IncomingMessage, trustProxy: boolean): void {
  const isSecure = secure(req, trustProxy);
  res.setHeader("set-cookie", [
    serializeCookie(SESSION_COOKIE, "", { maxAgeSeconds: 0, secure: isSecure }),
    serializeCookie(CSRF_COOKIE, "", { maxAgeSeconds: 0, secure: isSecure }),
  ]);
}

function requireAdmin(principal: Principal): void {
  if (principal.user.role !== "admin") throw new HttpError(403, "admin only");
}

function adminView(user: UserRow, sessions: number) {
  return { ...publicUser(user), sessions };
}

/**
 * Routes under `/api/auth`. Returns true when the request was handled.
 *
 * `principal` is the caller resolved from the session cookie, or undefined
 * when the request is unauthenticated. Mutating routes require a valid CSRF
 * pair, which is checked by the caller before dispatch.
 */
export async function handleAuthRoutes(
  context: AuthContext,
  principal: Principal | undefined,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
): Promise<boolean> {
  const path = url.pathname;
  const method = req.method ?? "GET";
  const { service } = context;

  // Public: the login gate needs to know whether to offer "register" before
  // anyone is signed in. It exposes only two booleans, no account data.
  if (path === "/api/auth/status" && method === "GET") {
    sendJson(res, 200, {
      hasAccounts: service.store.countUsers() > 0,
      registrationOpen: service.store.registrationOpen(),
    });
    return true;
  }

  if (path === "/api/auth/register" && method === "POST") {
    const body = await readJson(req);
    const result = await service.register({
      username: body.username,
      displayName: body.displayName,
      password: body.password,
      ip: ipOf(req, context.trustProxy),
    });
    setSessionCookies(res, req, context.trustProxy, result.token, result.csrf);
    sendJson(res, 201, { user: publicUser(result.user), csrf: result.csrf });
    return true;
  }

  if (path === "/api/auth/login" && method === "POST") {
    const body = await readJson(req);
    const result = await service.login({
      username: body.username,
      password: body.password,
      ip: ipOf(req, context.trustProxy),
      userAgent: req.headers["user-agent"],
    });
    setSessionCookies(res, req, context.trustProxy, result.token, result.csrf);
    sendJson(res, 200, { user: publicUser(result.user), csrf: result.csrf });
    return true;
  }

  if (path === "/api/auth/logout" && method === "POST") {
    const cookies = parseCookies(req.headers.cookie);
    service.logout(cookies.get(SESSION_COOKIE));
    clearSessionCookies(res, req, context.trustProxy);
    sendJson(res, 200, { ok: true });
    return true;
  }

  if (path === "/api/auth/me" && method === "GET") {
    if (!principal) {
      if (process.env.NOVA_GUEST_MODE === "true") {
        const result = await service.registerGuest({
          ip: ipOf(req, context.trustProxy),
          userAgent: req.headers["user-agent"],
        });
        setSessionCookies(res, req, context.trustProxy, result.token, result.csrf);
        sendJson(res, 200, {
          user: publicUser(result.user),
          csrf: result.csrf,
          registrationOpen: service.store.registrationOpen(),
        });
        return true;
      }
      sendJson(res, 401, { error: "not signed in" });
      return true;
    }
    const cookies = parseCookies(req.headers.cookie);
    let csrf = cookies.get(CSRF_COOKIE);
    if (!csrf) {
      csrf = service.csrfFor(principal.sessionId);
      res.setHeader(
        "set-cookie",
        serializeCookie(CSRF_COOKIE, csrf, {
          maxAgeSeconds: Math.floor(SESSION_SLIDING_MS / 1_000),
          secure: secure(req, context.trustProxy),
        }),
      );
    }
    sendJson(res, 200, {
      user: publicUser(principal.user),
      csrf,
      registrationOpen: service.store.registrationOpen(),
    });
    return true;
  }

  if (path === "/api/auth/password" && method === "POST") {
    if (!principal) throw new HttpError(401, "not signed in");
    const body = await readJson(req);
    const next = validatePassword(body.newPassword);
    if (!next.ok) throw new HttpError(400, next.error);
    // Re-authenticate before changing a password.
    await service.login({
      username: principal.user.username,
      password: body.currentPassword,
      ip: ipOf(req, context.trustProxy),
      userAgent: req.headers["user-agent"],
    });
    await service.store.setPassword(principal.user.id, next.value, principal.user.id);
    clearSessionCookies(res, req, context.trustProxy);
    sendJson(res, 200, { ok: true });
    return true;
  }

  // ------------------------------------------------------------ admin routes

  if (path === "/api/admin/users" && method === "GET") {
    if (!principal) throw new HttpError(401, "not signed in");
    requireAdmin(principal);
    const users = service.store.listUsers().map((user) => adminView(user, service.store.countSessions(user.id)));
    sendJson(res, 200, { users, registrationOpen: service.store.registrationOpen() });
    return true;
  }

  const adminUserMatch = path.match(/^\/api\/admin\/users\/([^/]+)$/);
  if (adminUserMatch) {
    if (!principal) throw new HttpError(401, "not signed in");
    requireAdmin(principal);
    const id = decodeURIComponent(adminUserMatch[1] ?? "");
    const target = service.store.findUserById(id);
    if (!target) throw new HttpError(404, "unknown user");

    if (method === "PATCH") {
      const body = await readJson(req);
      const disabled = boolField(body, "disabled");
      if (disabled !== undefined) {
        if (target.id === principal.user.id && disabled) {
          throw new HttpError(400, "you cannot disable your own account");
        }
        service.store.setStatus(target.id, disabled ? "disabled" : "active", principal.user.id);
        if (disabled) await service.dropSessions(target.id);
      }
      const password = textField(body, "password");
      if (password !== undefined) {
        const checked = validatePassword(password);
        if (!checked.ok) throw new HttpError(400, checked.error);
        await service.store.setPassword(target.id, checked.value, principal.user.id);
        await service.dropSessions(target.id);
      }
      const fresh = service.store.findUserById(target.id);
      if (!fresh) throw new HttpError(404, "unknown user");
      sendJson(res, 200, { user: adminView(fresh, service.store.countSessions(fresh.id)) });
      return true;
    }
    if (method === "DELETE") {
      throw new HttpError(409, "account deletion is not enabled; disable the account instead");
    }
  }

  if (path === "/api/admin/settings" && method === "GET") {
    if (!principal) throw new HttpError(401, "not signed in");
    requireAdmin(principal);
    sendJson(res, 200, { registrationOpen: service.store.registrationOpen() });
    return true;
  }

  if (path === "/api/admin/settings" && method === "PATCH") {
    if (!principal) throw new HttpError(401, "not signed in");
    requireAdmin(principal);
    const body = await readJson(req);
    const open = boolField(body, "registrationOpen");
    if (open === undefined) throw new HttpError(400, "registrationOpen is required");
    service.store.setSetting("openRegistration", open ? "true" : "false");
    service.store.audit(principal.user.id, "registration_toggle", null, open ? "open" : "closed");
    sendJson(res, 200, { registrationOpen: service.store.registrationOpen() });
    return true;
  }

  if (path === "/api/admin/memory" && method === "GET") {
    if (!principal) throw new HttpError(401, "not signed in");
    requireAdmin(principal);
    const config = effectiveMemoryConfig(service.registry.baseConfig(), readMemoryConfig(service.store));
    sendJson(res, 200, { memory: publicMemoryConfig(config) });
    return true;
  }

  if (path === "/api/admin/memory" && method === "PUT") {
    if (!principal) throw new HttpError(401, "not signed in");
    requireAdmin(principal);
    const body = await readJson(req);
    const current = effectiveMemoryConfig(service.registry.baseConfig(), readMemoryConfig(service.store));
    const saved = writeMemoryConfig(service.store, body, current);
    service.store.audit(principal.user.id, "memory_config", null, JSON.stringify({ vectors: saved.vectors, ranking: saved.ranking, rerank: saved.rerank }));
    const busy = await service.reloadModel();
    sendJson(res, 200, { memory: publicMemoryConfig(saved), busy });
    return true;
  }

  if (path === "/api/admin/audit" && method === "GET") {
    if (!principal) throw new HttpError(401, "not signed in");
    requireAdmin(principal);
    const limit = Number(url.searchParams.get("limit") ?? "100");
    sendJson(res, 200, { entries: service.store.recentAudit(Number.isFinite(limit) ? limit : 100) });
    return true;
  }

  if (path === "/api/admin/runtime" && method === "GET") {
    if (!principal) throw new HttpError(401, "not signed in");
    requireAdmin(principal);
    sendJson(res, 200, {
      dataDir: service.config.dataDir,
      workspaceDir: service.config.workspaceDir,
      settings: readRuntimeSettings(),
      settingsPath: runtimeSettingsPath(),
    });
    return true;
  }

  if (path === "/api/admin/runtime" && method === "PUT") {
    if (!principal) throw new HttpError(401, "not signed in");
    requireAdmin(principal);
    const body = await readJson(req);
    const saved = writeRuntimeSettings(body);
    service.store.audit(principal.user.id, "runtime_config", null, JSON.stringify(saved));
    sendJson(res, 200, {
      saved,
      settingsPath: runtimeSettingsPath(),
      // A running process keeps the paths it booted with: the shard registry,
      // the SQLite handle and the workspace root are all already open.
      restartRequired: true,
    });
    return true;
  }

  if (path === "/api/admin/restart" && method === "POST") {
    if (!principal) throw new HttpError(401, "not signed in");
    requireAdmin(principal);
    service.store.audit(principal.user.id, "process_restart", null, "requested");
    // Answer first: the client needs the acknowledgement before the socket is
    // closed. The desktop supervisor and an external process manager both
    // start the backend again; a bare `npm start` will simply stop here.
    sendJson(res, 200, { restarting: true });
    setTimeout(() => process.exit(0), 250);
    return true;
  }

  if (path === "/api/admin/model" && method === "GET") {
    if (!principal) throw new HttpError(401, "not signed in");
    const status = service.modelStatus();
    const safeDetail = principal.user.role === "admin"
      ? status.detail
      : (status.detail ?? "").replace(/\s*\([^)]*[\\/][^)]*\)/g, "");
    sendJson(res, 200, {
      model: publicModelConfig(service.store, principal.user.id) ?? publicModelConfig(service.store) ?? null,
      profiles: publicModelProfiles(service.store, principal.user.id),
      ready: status.ready,
      detail: safeDetail,
    });
    return true;
  }

  if (path === "/api/admin/model" && method === "PUT") {
    if (!principal) throw new HttpError(401, "not signed in");
    const body = await readJson(req);
    const rawBaseUrl = typeof body.baseUrl === "string" ? body.baseUrl.trim() : "";
    if (rawBaseUrl.length > 0) {
      if (principal.user.role !== "admin") {
        throw new HttpError(403, "custom baseUrl requires admin");
      }
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(rawBaseUrl);
      } catch {
        throw new HttpError(400, "invalid baseUrl");
      }
      try {
        await assertAllowedUrl(parsedUrl, service.registry.baseConfig().allowPrivateFetch);
      } catch (error) {
        throw new HttpError(400, error instanceof Error ? error.message : "blocked baseUrl");
      }
    }
    const saved = writeModelConfig(service.store, body, principal.user.id);
    upsertModelProfile(service.store, saved, principal.user.id);
    if (principal.user.role === "admin") writeModelConfig(service.store, body);
    service.store.audit(principal.user.id, "model_config", null, "updated");
    const reloaded = await service.registry.reloadUser(principal.user.id);
    const busy = principal.user.role === "admin" ? await service.reloadModel() : (reloaded ? [] : [principal.user.id]);
    sendJson(res, 200, {
      model: publicModelConfig(service.store, principal.user.id) ?? null,
      profiles: publicModelProfiles(service.store, principal.user.id),
      ready: service.modelStatus().ready,
      busy,
    });
    return true;
  }

  if (path === "/api/admin/model/select" && method === "POST") {
    if (!principal) throw new HttpError(401, "not signed in");
    const body = await readJson(req);
    const id = typeof body.id === "string" ? body.id.trim() : "";
    const selected = selectModelProfile(service.store, id, principal.user.id);
    if (!selected) throw new HttpError(404, "model profile not found");
    if (principal.user.role === "admin") writeModelConfig(service.store, selected);
    const reloaded = await service.registry.reloadUser(principal.user.id);
    const busy = principal.user.role === "admin" ? await service.reloadModel() : (reloaded ? [] : [principal.user.id]);
    sendJson(res, 200, {
      model: publicModelConfig(service.store, principal.user.id) ?? null,
      profiles: publicModelProfiles(service.store, principal.user.id),
      ready: service.modelStatus().ready,
      busy,
    });
    return true;
  }

  const profileDeleteMatch = path.match(/^\/api\/admin\/model\/profiles\/([^/]+)$/);
  if (profileDeleteMatch && method === "DELETE") {
    if (!principal) throw new HttpError(401, "not signed in");
    const id = decodeURIComponent(profileDeleteMatch[1] ?? "");
    deleteModelProfile(service.store, id, principal.user.id);
    sendJson(res, 200, {
      profiles: publicModelProfiles(service.store, principal.user.id),
    });
    return true;
  }

  if (path === "/api/admin/model" && method === "DELETE") {
    if (!principal) throw new HttpError(401, "not signed in");
    clearModelConfig(service.store, principal.user.id);
    if (principal.user.role === "admin") clearModelConfig(service.store);
    service.store.audit(principal.user.id, "model_config", null, "cleared");
    const reloaded = await service.registry.reloadUser(principal.user.id);
    const busy = principal.user.role === "admin" ? await service.reloadModel() : (reloaded ? [] : [principal.user.id]);
    sendJson(res, 200, { model: null, ready: service.modelStatus().ready, busy });
    return true;
  }

  if (path === "/api/admin/model/test" && method === "POST") {
    if (!principal) throw new HttpError(401, "not signed in");
    requireAdmin(principal);
    const body = await readJson(req);
    const hasDraft = ["provider", "model", "baseUrl", "apiKey", "wire"].some((key) => body[key] !== undefined);
    const current = readModelConfig(service.store, principal.user.id) ?? readModelConfig(service.store);
    const config = hasDraft
      ? parseModelConfigInput(body, current)
      : current;
    if (!config) throw new HttpError(400, "no model configured");

    const baseConfig = service.registry.baseConfig();
    if (config.baseUrl) {
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(config.baseUrl);
      } catch {
        throw new HttpError(400, "invalid baseUrl");
      }
      try {
        await assertAllowedUrl(parsedUrl, baseConfig.allowPrivateFetch);
      } catch (error) {
        throw new HttpError(400, error instanceof Error ? error.message : "blocked baseUrl");
      }
    }

    const result = await probeModel({
      ...baseConfig,
      providerId: config.provider,
      modelId: config.model,
      baseUrl: config.baseUrl,
      apiKey: config.apiKey,
      modelWire: config.wire,
    });
    service.store.audit(principal.user.id, "model_test", null, result.ok ? "ok" : "failed");
    sendJson(res, result.ok ? 200 : 502, {
      ...result,
      tested: `${config.provider}/${config.model}`,
      // `error` is what the browser client surfaces on a non-2xx response.
      ...(result.ok ? {} : { error: result.detail }),
    });
    return true;
  }

  if (path === "/api/admin/hosts" && method === "GET") {
    if (!principal) throw new HttpError(401, "not signed in");
    requireAdmin(principal);
    sendJson(res, 200, { open: service.registry.openIds(), count: service.registry.size() });
    return true;
  }

  const hostMatch = path.match(/^\/api\/admin\/hosts\/([^/]+)$/);
  if (hostMatch && method === "DELETE") {
    if (!principal) throw new HttpError(401, "not signed in");
    requireAdmin(principal);
    const id = decodeURIComponent(hostMatch[1] ?? "");
    // Closing an unknown or already-closed shard is a no-op, not an error:
    // the point is "make sure this directory is quiescent before backup".
    if (!service.store.findUserById(id)) throw new HttpError(404, "unknown user");
    await service.registry.close(id);
    service.store.audit(principal.user.id, "host_close", id, "admin");
    sendJson(res, 200, { ok: true, open: service.registry.openIds(), count: service.registry.size() });
    return true;
  }

  return false;
}

export function authErrorToHttp(error: AuthError): HttpError {
  return new HttpError(error.status, error.message);
}
