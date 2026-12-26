import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  LOCK_MS,
  MAX_FAILED_ATTEMPTS,
  SESSION_ABSOLUTE_MS,
  SESSION_SLIDING_MS,
} from "./policy.ts";
import { hashPassword, verifyPassword, burnPasswordCheck } from "./password.ts";
import { hashToken, newId, newToken } from "./session.ts";

export type Role = "admin" | "member";
export type Status = "active" | "disabled";

export type UserRow = {
  id: string;
  username: string;
  usernameFold: string;
  role: Role;
  status: Status;
  displayName: string;
  createdAt: number;
  lastLoginAt: number | null;
  failedAttempts: number;
  lockedUntil: number | null;
};

export type SessionRow = {
  id: string;
  userId: string;
  createdAt: number;
  expiresAt: number;
  lastSeenAt: number;
};

export type AuditRow = {
  id: number;
  at: number;
  actorUserId: string | null;
  action: string;
  target: string | null;
  detail: string | null;
};

export type AuthFailure =
  | { kind: "unknown" }
  | { kind: "disabled" }
  | { kind: "locked"; until: number }
  | { kind: "wrong" };

export type LoginResult =
  | { ok: true; user: UserRow; session: SessionRow; csrf: string; cookie: string }
  | { ok: false; failure: AuthFailure };

export type CreateUserInput = {
  username: string;
  displayName: string;
  password: string;
};

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;

CREATE TABLE IF NOT EXISTS users (
  id              TEXT PRIMARY KEY,
  username        TEXT NOT NULL UNIQUE,
  username_fold   TEXT NOT NULL UNIQUE,
  display_name    TEXT NOT NULL,
  password_hash   BLOB NOT NULL,
  password_salt   BLOB NOT NULL,
  role            TEXT NOT NULL CHECK (role IN ('admin', 'member')),
  status          TEXT NOT NULL CHECK (status IN ('active', 'disabled')),
  created_at      INTEGER NOT NULL,
  last_login_at   INTEGER,
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  locked_until    INTEGER
) STRICT;

CREATE TABLE IF NOT EXISTS sessions (
  id              TEXT PRIMARY KEY,
  user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at      INTEGER NOT NULL,
  expires_at      INTEGER NOT NULL,
  last_seen_at    INTEGER NOT NULL,
  user_agent_hash TEXT,
  ip_hash         TEXT
) STRICT;
CREATE INDEX IF NOT EXISTS sessions_by_user ON sessions (user_id, expires_at);

CREATE TABLE IF NOT EXISTS audit (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  at             INTEGER NOT NULL,
  actor_user_id  TEXT,
  action         TEXT NOT NULL,
  target         TEXT,
  detail         TEXT
) STRICT;
CREATE INDEX IF NOT EXISTS audit_by_time ON audit (at DESC);

CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT;
`;

type RawUser = Record<string, unknown>;

function toUser(row: RawUser): UserRow {
  return {
    id: String(row.id),
    username: String(row.username),
    usernameFold: String(row.username_fold),
    role: String(row.role) as Role,
    status: String(row.status) as Status,
    displayName: String(row.display_name),
    createdAt: Number(row.created_at),
    lastLoginAt: row.last_login_at === null || row.last_login_at === undefined ? null : Number(row.last_login_at),
    failedAttempts: Number(row.failed_attempts ?? 0),
    lockedUntil: row.locked_until === null || row.locked_until === undefined ? null : Number(row.locked_until),
  };
}

function toSession(row: RawUser): SessionRow {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    createdAt: Number(row.created_at),
    expiresAt: Number(row.expires_at),
    lastSeenAt: Number(row.last_seen_at),
  };
}

export class AuthStore {
  readonly path: string;
  private readonly db: DatabaseSync;

  private constructor(path: string, db: DatabaseSync) {
    this.path = path;
    this.db = db;
  }

  static open(dataDir: string): AuthStore {
    const path = join(dataDir, "auth.sqlite");
    mkdirSync(dirname(path), { recursive: true });
    const db = new DatabaseSync(path);
    db.exec(SCHEMA);
    return new AuthStore(path, db);
  }

  close(): void {
    this.db.close();
  }

  // ---------------------------------------------------------------- settings

  getSetting(key: string): string | undefined {
    const row = this.db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as RawUser | undefined;
    return row ? String(row.value) : undefined;
  }

  setSetting(key: string, value: string): void {
    this.db
      .prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(key, value);
  }

  deleteSetting(key: string): void {
    this.db.prepare("DELETE FROM settings WHERE key = ?").run(key);
  }

  registrationOpen(): boolean {
    return this.getSetting("openRegistration") !== "false";
  }

  // ------------------------------------------------------------------- users

  countUsers(): number {
    const row = this.db.prepare("SELECT count(*) AS n FROM users").get() as RawUser;
    return Number(row.n);
  }

  findUserById(id: string): UserRow | undefined {
    const row = this.db.prepare("SELECT * FROM users WHERE id = ?").get(id) as RawUser | undefined;
    return row ? toUser(row) : undefined;
  }

  findUserByName(fold: string): UserRow | undefined {
    const row = this.db.prepare("SELECT * FROM users WHERE username_fold = ?").get(fold) as RawUser | undefined;
    return row ? toUser(row) : undefined;
  }

  listUsers(): UserRow[] {
    const rows = this.db.prepare("SELECT * FROM users ORDER BY created_at ASC").all() as RawUser[];
    return rows.map(toUser);
  }

  /**
   * Creates the account and promotes it to admin when it is the first row.
   * The count and the insert share one write transaction, so two concurrent
   * registrations on an empty database cannot both become admin.
   */
  async createUser(input: CreateUserInput): Promise<{ user: UserRow; role: Role }> {
    const { hash, salt } = await hashPassword(input.password);
    const now = Date.now();
    const id = newId();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.db
        .prepare("SELECT id FROM users WHERE username_fold = ?")
        .get(input.username.toLowerCase());
      if (existing) {
        throw new DuplicateUsernameError();
      }
      const count = this.db.prepare("SELECT count(*) AS n FROM users").get() as RawUser;
      const role: Role = Number(count.n) === 0 ? "admin" : "member";
      this.db
        .prepare(
          `INSERT INTO users (id, username, username_fold, display_name, password_hash, password_salt,
             role, status, created_at, failed_attempts)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, 0)`,
        )
        .run(id, input.username, input.username.toLowerCase(), input.displayName, hash, salt, role, now);
      this.db
        .prepare("INSERT INTO audit (at, actor_user_id, action, target, detail) VALUES (?, ?, ?, ?, ?)")
        .run(now, id, "register", input.username, role);
      this.db.exec("COMMIT");
      const user = this.findUserById(id);
      if (!user) throw new Error("user disappeared after insert");
      return { user, role };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  async setPassword(userId: string, password: string, actorUserId: string | null): Promise<void> {
    const { hash, salt } = await hashPassword(password);
    this.db
      .prepare(
        "UPDATE users SET password_hash = ?, password_salt = ?, failed_attempts = 0, locked_until = NULL WHERE id = ?",
      )
      .run(hash, salt, userId);
    this.deleteSessionsFor(userId);
    this.audit(actorUserId, "reset_password", userId, null);
  }

  setStatus(userId: string, status: Status, actorUserId: string | null): boolean {
    const result = this.db.prepare("UPDATE users SET status = ? WHERE id = ?").run(status, userId);
    if (Number(result.changes) === 0) return false;
    if (status === "disabled") this.deleteSessionsFor(userId);
    this.audit(actorUserId, status === "disabled" ? "disable" : "enable", userId, null);
    return true;
  }

  // ---------------------------------------------------------------- sessions

  /** Issues a fresh session for an account that has already been authenticated. */
  openSession(
    userId: string,
    userAgentHash: string | null,
    ipHash: string | null,
  ): { session: SessionRow; token: string } {
    const token = newToken();
    const id = hashToken(token);
    const now = Date.now();
    const expiresAt = now + SESSION_SLIDING_MS;
    this.db
      .prepare(
        `INSERT INTO sessions (id, user_id, created_at, expires_at, last_seen_at, user_agent_hash, ip_hash)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, userId, now, expiresAt, now, userAgentHash, ipHash);
    return { session: { id, userId, createdAt: now, expiresAt, lastSeenAt: now }, token };
  }

  /**
   * Resolves a cookie to a session, sliding the expiry forward but never past
   * the absolute cap measured from the session's creation.
   */
  resolveSession(token: string): { user: UserRow; session: SessionRow } | undefined {
    const id = hashToken(token);
    const row = this.db.prepare("SELECT * FROM sessions WHERE id = ?").get(id) as RawUser | undefined;
    if (!row) return undefined;
    const session = toSession(row);
    const now = Date.now();
    if (session.expiresAt <= now) {
      this.db.prepare("DELETE FROM sessions WHERE id = ?").run(id);
      return undefined;
    }
    const user = this.findUserById(session.userId);
    if (!user || user.status !== "active") {
      this.db.prepare("DELETE FROM sessions WHERE id = ?").run(id);
      return undefined;
    }
    const absoluteCap = session.createdAt + SESSION_ABSOLUTE_MS;
    const nextExpiry = Math.min(now + SESSION_SLIDING_MS, absoluteCap);
    if (nextExpiry > session.expiresAt) {
      this.db
        .prepare("UPDATE sessions SET expires_at = ?, last_seen_at = ? WHERE id = ?")
        .run(nextExpiry, now, id);
      session.expiresAt = nextExpiry;
      session.lastSeenAt = now;
    } else {
      this.db.prepare("UPDATE sessions SET last_seen_at = ? WHERE id = ?").run(now, id);
      session.lastSeenAt = now;
    }
    return { user, session };
  }

  deleteSession(token: string): void {
    this.db.prepare("DELETE FROM sessions WHERE id = ?").run(hashToken(token));
  }

  deleteSessionsFor(userId: string): void {
    this.db.prepare("DELETE FROM sessions WHERE user_id = ?").run(userId);
  }

  countSessions(userId: string): number {
    const row = this.db
      .prepare("SELECT count(*) AS n FROM sessions WHERE user_id = ? AND expires_at > ?")
      .get(userId, Date.now()) as RawUser;
    return Number(row.n);
  }

  pruneSessions(): void {
    this.db.prepare("DELETE FROM sessions WHERE expires_at <= ?").run(Date.now());
  }

  /**
   * The audit table grows with every login, failure and admin action; on a
   * public registration that is unbounded. Keep the newest rows and drop the
   * rest at boot, the same way expired sessions are pruned.
   */
  pruneAudit(keep = 5_000): void {
    // SQLite rejects an aggregate wrapped in COALESCE inside a DELETE's
    // subquery ("misuse of aggregate"), and this runs from the AuthService
    // constructor — a bad spelling here would stop the server at boot. An
    // empty table makes the subquery NULL, which deletes nothing anyway.
    this.db
      .prepare("DELETE FROM audit WHERE id <= (SELECT MAX(id) FROM audit) - ?")
      .run(keep);
  }

  // ------------------------------------------------------------------- login

  async login(
    fold: string,
    password: string,
    userAgentHash: string | null,
    ipHash: string | null,
  ): Promise<LoginResult> {
    const user = this.findUserByName(fold);
    if (!user) {
      await burnPasswordCheck(password);
      return { ok: false, failure: { kind: "unknown" } };
    }
    const now = Date.now();
    if (user.status !== "active") {
      await burnPasswordCheck(password);
      return { ok: false, failure: { kind: "disabled" } };
    }
    if (user.lockedUntil !== null && user.lockedUntil > now) {
      await burnPasswordCheck(password);
      return { ok: false, failure: { kind: "locked", until: user.lockedUntil } };
    }
    const row = this.db
      .prepare("SELECT password_hash, password_salt FROM users WHERE id = ?")
      .get(user.id) as RawUser;
    const ok = await verifyPassword(
      password,
      Buffer.from(row.password_salt as Uint8Array),
      Buffer.from(row.password_hash as Uint8Array),
    );
    if (!ok) {
      const attempts = user.failedAttempts + 1;
      const lockedUntil = attempts >= MAX_FAILED_ATTEMPTS ? now + LOCK_MS : null;
      this.db
        .prepare("UPDATE users SET failed_attempts = ?, locked_until = ? WHERE id = ?")
        .run(attempts, lockedUntil, user.id);
      this.audit(user.id, "login_failed", user.username, `attempt ${attempts}`);
      if (lockedUntil !== null) {
        return { ok: false, failure: { kind: "locked", until: lockedUntil } };
      }
      return { ok: false, failure: { kind: "wrong" } };
    }
    this.db
      .prepare("UPDATE users SET failed_attempts = 0, locked_until = NULL, last_login_at = ? WHERE id = ?")
      .run(now, user.id);
    const { session, token } = this.openSession(user.id, userAgentHash, ipHash);
    const csrf = newToken();
    this.audit(user.id, "login", user.username, null);
    const fresh = this.findUserById(user.id) ?? user;
    return { ok: true, user: fresh, session, csrf, cookie: token };
  }

  // ------------------------------------------------------------------- audit

  audit(actorUserId: string | null, action: string, target: string | null, detail: string | null): void {
    this.db
      .prepare("INSERT INTO audit (at, actor_user_id, action, target, detail) VALUES (?, ?, ?, ?, ?)")
      .run(Date.now(), actorUserId, action, target, detail);
  }

  recentAudit(limit = 100): AuditRow[] {
    const rows = this.db
      .prepare("SELECT * FROM audit ORDER BY at DESC LIMIT ?")
      .all(Math.max(1, Math.min(1_000, limit))) as RawUser[];
    return rows.map((row) => ({
      id: Number(row.id),
      at: Number(row.at),
      actorUserId: row.actor_user_id === null ? null : String(row.actor_user_id),
      action: String(row.action),
      target: row.target === null ? null : String(row.target),
      detail: row.detail === null ? null : String(row.detail),
    }));
  }
}

export class DuplicateUsernameError extends Error {
  constructor() {
    super("username is taken");
  }
}

