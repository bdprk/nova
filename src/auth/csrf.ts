import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const CSRF_COOKIE = "nova_csrf";

/**
 * Signed double-submit token.
 *
 * The cookie is readable by the page's own JavaScript (it must be, so the
 * client can echo it), so a plain random value would be forgeable by anyone
 * who can write a cookie on a parent domain. Signing the value with a
 * per-install secret and binding it to the session id removes that: the
 * attacker cannot produce a valid signature for their own chosen value.
 */
export function issueCsrf(secret: string, sessionId: string): string {
  const nonce = randomBytes(16).toString("base64url");
  const mac = createHmac("sha256", secret).update(`${sessionId}.${nonce}`).digest("base64url");
  return `${nonce}.${mac}`;
}

export function verifyCsrf(secret: string, sessionId: string, token: string | undefined): boolean {
  if (!token) return false;
  const dot = token.lastIndexOf(".");
  if (dot <= 0) return false;
  const nonce = token.slice(0, dot);
  const mac = token.slice(dot + 1);
  const expected = createHmac("sha256", secret).update(`${sessionId}.${nonce}`).digest("base64url");
  const left = Buffer.from(mac, "utf8");
  const right = Buffer.from(expected, "utf8");
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

