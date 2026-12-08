import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

export const SESSION_COOKIE = "nova_session";
export const CSRF_HEADER = "x-nova-csrf";

export function newToken(): string {
  return randomBytes(32).toString("base64url");
}

export function newId(): string {
  return randomBytes(16).toString("hex");
}

/** Session rows store only this digest, so a database leak does not hand out cookies. */
export function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function hashIp(ip: string | undefined): string | null {
  if (!ip) return null;
  return createHash("sha256").update(ip, "utf8").digest("hex");
}

export function hashUserAgent(userAgent: string | undefined): string | null {
  if (!userAgent) return null;
  return createHash("sha256").update(userAgent, "utf8").digest("hex");
}

export function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

export function parseCookies(header: string | undefined): Map<string, string> {
  const cookies = new Map<string, string>();
  if (!header) return cookies;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    let value = part.slice(eq + 1).trim();
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    if (name.length > 0) cookies.set(name, value);
  }
  return cookies;
}

export type CookieOptions = {
  maxAgeSeconds?: number;
  secure?: boolean;
  path?: string;
};

export function serializeCookie(name: string, value: string, options: CookieOptions = {}): string {
  const parts = [`${name}=${value}`, `Path=${options.path ?? "/"}`, "HttpOnly", "SameSite=Lax"];
  if (options.maxAgeSeconds !== undefined) parts.push(`Max-Age=${Math.max(0, Math.floor(options.maxAgeSeconds))}`);
  if (options.secure) parts.push("Secure");
  return parts.join("; ");
}

/**
 * The caller's IP as seen through a reverse proxy. Only trust forwarded
 * headers when the operator opted in, otherwise a client can spoof its own
 * throttle key.
 */
export function clientIp(
  headers: Record<string, string | string[] | undefined>,
  remoteAddress: string | undefined,
  trustProxy: boolean,
): string {
  if (trustProxy) {
    const forwarded = headers["x-forwarded-for"];
    const first = Array.isArray(forwarded) ? forwarded[0] : forwarded;
    if (first) {
      const candidate = first.split(",")[0]?.trim();
      if (candidate) return candidate;
    }
    const real = headers["x-real-ip"];
    const realValue = Array.isArray(real) ? real[0] : real;
    if (realValue) return realValue.trim();
  }
  return remoteAddress ?? "unknown";
}

