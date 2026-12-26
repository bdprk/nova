import { randomBytes } from "node:crypto";
import type { NovaConfig } from "../config.ts";
import { HostRegistry } from "../host-registry.ts";
import { adoptLegacyShard } from "../legacy-adopt.ts";
import { issueCsrf, verifyCsrf } from "./csrf.ts";
import {
  LOGIN_PER_ACCOUNT,
  LOGIN_PER_IP,
  LOGIN_WINDOW_MS,
  REGISTER_PER_IP,
  REGISTER_WINDOW_MS,
  validateDisplayName,
  validatePassword,
  validateUsername,
} from "./policy.ts";
import { hashIp, hashUserAgent, SESSION_COOKIE, hashToken } from "./session.ts";
import { CSRF_COOKIE } from "./csrf.ts";
import { AuthStore, DuplicateUsernameError, type SessionRow, type UserRow } from "./store.ts";
import { SlidingWindow } from "./throttle.ts";
import { createAgentModelSetup } from "../models.ts";
import { loadConfig } from "../config.ts";

export type AuthUser = {
  id: string;
  username: string;
  displayName: string;
  role: "admin" | "member";
  status: "active" | "disabled";
  createdAt: number;
  lastLoginAt: number | null;
};

export type Principal = { user: UserRow; session: SessionRow; sessionId: string };

export function publicUser(user: UserRow): AuthUser {
  return {
    id: user.id,
    username: user.username,
    displayName: user.displayName,
    role: user.role,
    status: user.status,
    createdAt: user.createdAt,
    lastLoginAt: user.lastLoginAt,
  };
}

export type AuthServiceOptions = {
  store: AuthStore;
  registry: HostRegistry;
  config: NovaConfig;
};

/**
 * Owns the account-facing operations: registration, login, session
 * resolution, CSRF, and the throttles in front of them.
 */
export class AuthService {
  readonly store: AuthStore;
  readonly registry: HostRegistry;
  readonly config: NovaConfig;
  readonly secret: string;

  private readonly loginByAccount = new SlidingWindow(LOGIN_PER_ACCOUNT, LOGIN_WINDOW_MS);
  private readonly loginByIp = new SlidingWindow(LOGIN_PER_IP, LOGIN_WINDOW_MS);
  private readonly registerByIp = new SlidingWindow(REGISTER_PER_IP, REGISTER_WINDOW_MS);

  constructor(options: AuthServiceOptions) {
    this.store = options.store;
    this.registry = options.registry;
    this.config = options.config;
    this.secret = this.loadSecret();
    this.store.pruneSessions();
    this.store.pruneAudit();
  }

  /** The CSRF signing key lives with the identity data so restarts keep tokens valid. */
  private loadSecret(): string {
    const existing = this.store.getSetting("csrfSecret");
    if (existing) return existing;
    const secret = randomBytes(32).toString("base64url");
    this.store.setSetting("csrfSecret", secret);
    return secret;
  }

  /**
   * Whether a model can be resolved right now, and why not when it cannot.
   *
   * Checked with the same `createAgentModelSetup` the host uses, so the admin
   * panel cannot report "ready" while a shard would still fail to open.
   */
  modelStatus(): { ready: boolean; detail: string | null } {
    try {
      const setup = createAgentModelSetup(this.registry.baseConfig());
      return { ready: true, detail: `${setup.providerId}/${setup.modelId} from ${setup.source}` };
    } catch (error) {
      return { ready: false, detail: error instanceof Error ? error.message : String(error) };
    }
  }

  /**
   * Called after the admin saves a model so open shards pick it up.
   *
   * Idle shards are closed and reopen with the new config on their next
   * request. A shard in the middle of a turn keeps the old model so the turn
   * is not killed; it picks the new one up when it is next opened. Returns the
   * ids that kept the old model.
   */
  async reloadModel(): Promise<string[]> {
    // Re-read from disk: the new values live in auth.sqlite, which
    // `loadConfig` consults after the environment and file config.
    this.registry.setBaseConfig(loadConfig());
    return this.registry.reloadIdle();
  }

  // ------------------------------------------------------------- registration

  async register(input: {
    username: unknown;
    displayName: unknown;
    password: unknown;
    ip: string;
  }): Promise<{ user: UserRow; session: SessionRow; token: string; csrf: string }> {
    if (!this.store.registrationOpen()) {
      throw new AuthError(403, "registration is closed");
    }
    const wait = this.registerByIp.hit(hashIp(input.ip) ?? "unknown");
    if (wait > 0) throw new AuthError(429, "too many registrations, try again later");

    const name = validateUsername(input.username);
    if (!name.ok) throw new AuthError(400, name.error);
    const password = validatePassword(input.password);
    if (!password.ok) throw new AuthError(400, password.error);
    const displayName = validateDisplayName(input.displayName, name.value.username);
    if (!displayName.ok) throw new AuthError(400, displayName.error);

    let created: { user: UserRow; role: "admin" | "member" };
    try {
      created = await this.store.createUser({
        username: name.value.username,
        displayName: displayName.value,
        password: password.value,
      });
    } catch (error) {
      if (error instanceof DuplicateUsernameError) {
        throw new AuthError(409, "username is taken");
      }
      throw error;
    }

    HostRegistry.ensureShard(this.config, created.user.id);
    const adopted = adoptLegacyShard(this.config, created.user.id);
    if (adopted.adopted) {
      this.store.audit(created.user.id, "legacy_data_adopted", created.user.username, adopted.moved.join(","));
    }
    this.store.audit(created.user.id, "shard_created", created.user.username, null);
    return this.startSession(created.user.id, input.ip, undefined);
  }

  async registerGuest(input: {
    ip: string;
    userAgent: string | undefined;
  }): Promise<{ user: UserRow; session: SessionRow; token: string; csrf: string }> {
    const wait = this.registerByIp.hit(hashIp(input.ip) ?? "unknown");
    if (wait > 0) throw new AuthError(429, "too many registrations, try again later");

    const suffix = randomBytes(4).toString("hex");
    const username = `guest_${suffix}`;
    const password = randomBytes(18).toString("base64url");
    const created = await this.store.createUser({
      username,
      displayName: `Guest ${suffix.slice(0, 4)}`,
      password,
    });

    HostRegistry.ensureShard(this.config, created.user.id);
    this.store.audit(created.user.id, "shard_created", created.user.username, "guest");
    return this.startSession(created.user.id, input.ip, input.userAgent);
  }

  // -------------------------------------------------------------------- login

  async login(input: {
    username: unknown;
    password: unknown;
    ip: string;
    userAgent: string | undefined;
  }): Promise<{ user: UserRow; session: SessionRow; token: string; csrf: string }> {
    if (typeof input.username !== "string" || typeof input.password !== "string") {
      throw new AuthError(400, "username and password are required");
    }
    const fold = input.username.trim().toLowerCase();
    const ipKey = hashIp(input.ip) ?? "unknown";

    const ipWait = this.loginByIp.hit(ipKey);
    if (ipWait > 0) throw new AuthError(429, "too many attempts, try again later");
    const accountWait = this.loginByAccount.hit(`${ipKey}:${fold}`);
    if (accountWait > 0) throw new AuthError(429, "too many attempts, try again later");

    const result = await this.store.login(
      fold,
      input.password,
      hashUserAgent(input.userAgent),
      hashIp(input.ip),
    );
    if (!result.ok) {
      switch (result.failure.kind) {
        case "locked":
          throw new AuthError(429, "account is temporarily locked");
        case "disabled":
          throw new AuthError(403, "account is disabled");
        default:
          // Deliberately identical for unknown user and wrong password.
          throw new AuthError(401, "invalid username or password");
      }
    }
    this.loginByAccount.reset(`${ipKey}:${fold}`);
    return {
      user: result.user,
      session: result.session,
      token: result.cookie,
      csrf: issueCsrf(this.secret, result.session.id),
    };
  }

  private startSession(
    userId: string,
    ip: string,
    userAgent: string | undefined,
  ): { user: UserRow; session: SessionRow; token: string; csrf: string } {
    const user = this.store.findUserById(userId);
    if (!user) throw new AuthError(401, "invalid username or password");
    const { session, token } = this.store.openSession(user.id, hashUserAgent(userAgent), hashIp(ip));
    this.store.audit(user.id, "session_start", user.username, null);
    return { user, session, token, csrf: issueCsrf(this.secret, session.id) };
  }

  // ----------------------------------------------------------------- session

  /** Resolves the session cookie, or undefined when it is missing or stale. */
  authenticate(cookieToken: string | undefined): Principal | undefined {
    if (!cookieToken) return undefined;
    const resolved = this.store.resolveSession(cookieToken);
    if (!resolved) return undefined;
    return { user: resolved.user, session: resolved.session, sessionId: resolved.session.id };
  }

  csrfFor(sessionId: string): string {
    return issueCsrf(this.secret, sessionId);
  }

  checkCsrf(principal: Principal, cookieValue: string | undefined, headerValue: string | undefined): boolean {
    if (!cookieValue || !headerValue) return false;
    if (cookieValue !== headerValue) return false;
    return verifyCsrf(this.secret, principal.sessionId, headerValue);
  }

  logout(cookieToken: string | undefined): void {
    if (!cookieToken) return;
    this.store.deleteSession(cookieToken);
  }

  /** Used by the admin surface when an account is disabled or reset. */
  async dropSessions(userId: string): Promise<void> {
    this.store.deleteSessionsFor(userId);
    await this.registry.close(userId);
  }

  static sessionIdOf(cookieToken: string): string {
    return hashToken(cookieToken);
  }
}

export class AuthError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export const COOKIE_NAMES = { session: SESSION_COOKIE, csrf: CSRF_COOKIE } as const;
