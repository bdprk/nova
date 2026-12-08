import { randomBytes, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

const scrypt = promisify(scryptCallback) as (
  password: string,
  salt: Buffer,
  keylen: number,
  options: { N: number; r: number; p: number; maxmem: number },
) => Promise<Buffer>;

export const SALT_BYTES = 16;
export const KEY_BYTES = 64;

const PARAMS = { N: 16_384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

/** A fixed salt used to spend the same CPU time when the account is unknown. */
const DUMMY_SALT = Buffer.alloc(SALT_BYTES, 0x5a);

export type PasswordHash = { hash: Buffer; salt: Buffer };

export async function hashPassword(password: string, salt?: Buffer): Promise<PasswordHash> {
  const actualSalt = salt ?? randomBytes(SALT_BYTES);
  const hash = await scrypt(password, actualSalt, KEY_BYTES, PARAMS);
  return { hash, salt: actualSalt };
}

export async function verifyPassword(
  password: string,
  salt: Buffer,
  expected: Buffer,
): Promise<boolean> {
  if (expected.length !== KEY_BYTES) return false;
  const actual = await scrypt(password, salt, KEY_BYTES, PARAMS);
  return timingSafeEqual(actual, expected);
}

/**
 * Spend one scrypt round so that "unknown user" and "wrong password" take the
 * same wall-clock time. Without this, login timing reveals which usernames
 * exist even though the response body is identical.
 */
export async function burnPasswordCheck(password: string): Promise<void> {
  await scrypt(password, DUMMY_SALT, KEY_BYTES, PARAMS);
}

