/**
 * Account policy constants and validators.
 *
 * These live in one place because they are quoted by the HTTP layer, the
 * store, and the tests. Changing a limit here changes it everywhere.
 */

/** Usernames are URL- and log-safe: no spaces, no Unicode confusables. */
export const USERNAME_PATTERN = /^[a-zA-Z0-9._-]{3,32}$/;

/** Display names are free-form but bounded. */
export const DISPLAY_NAME_MAX = 48;

export const PASSWORD_MIN = 8;
export const PASSWORD_MAX = 200;

/** Wrong passwords before the account locks itself. */
export const MAX_FAILED_ATTEMPTS = 5;
export const LOCK_MS = 15 * 60_000;

/** A session slides forward on use but never past its absolute deadline. */
export const SESSION_SLIDING_MS = 7 * 24 * 60 * 60_000;
export const SESSION_ABSOLUTE_MS = 30 * 24 * 60 * 60_000;

/** Login attempts per (ip, username) and per ip inside one window. */
export const LOGIN_WINDOW_MS = 15 * 60_000;
export const LOGIN_PER_ACCOUNT = 5;
export const LOGIN_PER_IP = 30;

/** Registrations per ip inside one window. */
export const REGISTER_WINDOW_MS = 60 * 60_000;
export const REGISTER_PER_IP = positiveInteger(process.env.NOVA_REGISTER_PER_IP, 5);

function positiveInteger(raw: string | undefined, fallback: number): number {
  const parsed = Number(raw ?? fallback);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export type Validation<T> = { ok: true; value: T } | { ok: false; error: string };

export function validateUsername(raw: unknown): Validation<{ username: string; fold: string }> {
  if (typeof raw !== "string") return { ok: false, error: "username must be a string" };
  const username = raw.trim();
  if (!USERNAME_PATTERN.test(username)) {
    return {
      ok: false,
      error: "username must be 3-32 characters of a-z, A-Z, 0-9, dot, underscore or dash",
    };
  }
  return { ok: true, value: { username, fold: username.toLowerCase() } };
}

export function validateDisplayName(raw: unknown, fallback: string): Validation<string> {
  if (raw === undefined || raw === null) return { ok: true, value: fallback };
  if (typeof raw !== "string") return { ok: false, error: "displayName must be a string" };
  const displayName = raw.replace(/\s+/g, " ").trim();
  if (displayName.length === 0) return { ok: true, value: fallback };
  if (displayName.length > DISPLAY_NAME_MAX) {
    return { ok: false, error: `displayName must be at most ${DISPLAY_NAME_MAX} characters` };
  }
  return { ok: true, value: displayName };
}

export function validatePassword(raw: unknown): Validation<string> {
  if (typeof raw !== "string") return { ok: false, error: "password must be a string" };
  if (raw.length < PASSWORD_MIN) {
    return { ok: false, error: `password must be at least ${PASSWORD_MIN} characters` };
  }
  if (raw.length > PASSWORD_MAX) {
    return { ok: false, error: `password must be at most ${PASSWORD_MAX} characters` };
  }
  return { ok: true, value: raw };
}

