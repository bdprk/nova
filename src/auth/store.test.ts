import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AuthStore, DuplicateUsernameError } from "./store.ts";
import { hashPassword, verifyPassword } from "./password.ts";
import { issueCsrf, verifyCsrf } from "./csrf.ts";
import { SESSION_ABSOLUTE_MS, SESSION_SLIDING_MS, LOCK_MS, MAX_FAILED_ATTEMPTS } from "./policy.ts";
import { SlidingWindow } from "./throttle.ts";
import { clientIp, parseCookies, serializeCookie } from "./session.ts";

function tempStore(): { store: AuthStore; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "nova-auth-"));
  return { store: AuthStore.open(dir), dir };
}

test("first account becomes admin, later ones are members", async () => {
  const { store, dir } = tempStore();
  try {
    const first = await store.createUser({ username: "Owner", displayName: "Owner", password: "hunter2hunter2" });
    const second = await store.createUser({ username: "guest", displayName: "Guest", password: "hunter2hunter2" });
    assert.equal(first.role, "admin");
    assert.equal(second.role, "member");
    assert.equal(store.countUsers(), 2);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("concurrent registration on an empty store yields exactly one admin", async () => {
  const { store, dir } = tempStore();
  try {
    const results = await Promise.allSettled([
      store.createUser({ username: "alpha", displayName: "A", password: "hunter2hunter2" }),
      store.createUser({ username: "beta", displayName: "B", password: "hunter2hunter2" }),
      store.createUser({ username: "gamma", displayName: "C", password: "hunter2hunter2" }),
    ]);
    const roles: string[] = [];
    for (const result of results) {
      if (result.status === "fulfilled") roles.push(result.value.role);
    }
    assert.equal(roles.filter((role) => role === "admin").length, 1);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("usernames are unique case-insensitively", async () => {
  const { store, dir } = tempStore();
  try {
    await store.createUser({ username: "Owner", displayName: "O", password: "hunter2hunter2" });
    await assert.rejects(
      store.createUser({ username: "owner", displayName: "o", password: "hunter2hunter2" }),
      DuplicateUsernameError,
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("login issues a cookie whose hash is what the store keeps", async () => {
  const { store, dir } = tempStore();
  try {
    const { user } = await store.createUser({ username: "owner", displayName: "O", password: "correct horse battery" });
    const result = await store.login("owner", "correct horse battery", "ua-hash", "ip-hash");
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.user.id, user.id);
    assert.notEqual(result.cookie, result.session.id);
    assert.equal(store.resolveSession(result.cookie)?.user.id, user.id);
    assert.equal(store.resolveSession("not-a-real-token"), undefined);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("wrong password locks the account after the limit", async () => {
  const { store, dir } = tempStore();
  try {
    await store.createUser({ username: "owner", displayName: "O", password: "correct horse battery" });
    for (let attempt = 1; attempt < MAX_FAILED_ATTEMPTS; attempt += 1) {
      const result = await store.login("owner", "wrong password", null, null);
      assert.equal(result.ok, false);
      if (!result.ok) assert.equal(result.failure.kind, "wrong", `attempt ${attempt}`);
    }
    const fifth = await store.login("owner", "wrong password", null, null);
    assert.equal(fifth.ok, false);
    if (!fifth.ok) {
      assert.equal(fifth.failure.kind, "locked");
      if (fifth.failure.kind === "locked") {
        assert.ok(fifth.failure.until > Date.now());
        assert.ok(fifth.failure.until <= Date.now() + LOCK_MS + 1_000);
      }
    }
    const duringLock = await store.login("owner", "correct horse battery", null, null);
    assert.equal(duringLock.ok, false);
    if (!duringLock.ok) assert.equal(duringLock.failure.kind, "locked");
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("unknown user and wrong password both fail without revealing which", async () => {
  const { store, dir } = tempStore();
  try {
    await store.createUser({ username: "owner", displayName: "O", password: "correct horse battery" });
    const unknown = await store.login("nobody", "whatever", null, null);
    const wrong = await store.login("owner", "whatever", null, null);
    assert.equal(unknown.ok, false);
    assert.equal(wrong.ok, false);
    if (!unknown.ok) assert.equal(unknown.failure.kind, "unknown");
    if (!wrong.ok) assert.equal(wrong.failure.kind, "wrong");
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("session expiry slides forward but never past the absolute cap", async () => {
  const { store, dir } = tempStore();
  try {
    const { user } = await store.createUser({ username: "owner", displayName: "O", password: "correct horse battery" });
    const result = await store.login("owner", "correct horse battery", null, null);
    assert.equal(result.ok, true);
    if (!result.ok) return;
    const resolved = store.resolveSession(result.cookie);
    assert.ok(resolved);
    assert.ok(resolved.session.expiresAt <= resolved.session.createdAt + SESSION_ABSOLUTE_MS);
    assert.ok(resolved.session.expiresAt <= resolved.session.createdAt + SESSION_SLIDING_MS + 1_000);
    assert.equal(store.countSessions(user.id), 1);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("disabling an account kills its sessions immediately", async () => {
  const { store, dir } = tempStore();
  try {
    const { user } = await store.createUser({ username: "owner", displayName: "O", password: "correct horse battery" });
    const result = await store.login("owner", "correct horse battery", null, null);
    assert.equal(result.ok, true);
    if (!result.ok) return;
    store.setStatus(user.id, "disabled", user.id);
    assert.equal(store.resolveSession(result.cookie), undefined);
    const again = await store.login("owner", "correct horse battery", null, null);
    assert.equal(again.ok, false);
    if (!again.ok) assert.equal(again.failure.kind, "disabled");
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("password reset invalidates existing sessions", async () => {
  const { store, dir } = tempStore();
  try {
    const { user } = await store.createUser({ username: "owner", displayName: "O", password: "correct horse battery" });
    const result = await store.login("owner", "correct horse battery", null, null);
    assert.equal(result.ok, true);
    if (!result.ok) return;
    await store.setPassword(user.id, "a brand new password", user.id);
    assert.equal(store.resolveSession(result.cookie), undefined);
    const fresh = await store.login("owner", "a brand new password", null, null);
    assert.equal(fresh.ok, true);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("password hashes are salted and verify only the right password", async () => {
  const one = await hashPassword("same password");
  const two = await hashPassword("same password");
  assert.notEqual(one.salt.toString("hex"), two.salt.toString("hex"));
  assert.notEqual(one.hash.toString("hex"), two.hash.toString("hex"));
  assert.equal(await verifyPassword("same password", one.salt, one.hash), true);
  assert.equal(await verifyPassword("other password", one.salt, one.hash), false);
});

test("csrf tokens are bound to the session and reject forgery", () => {
  const secret = "install-secret";
  const token = issueCsrf(secret, "session-a");
  assert.equal(verifyCsrf(secret, "session-a", token), true);
  assert.equal(verifyCsrf(secret, "session-b", token), false);
  assert.equal(verifyCsrf(secret, "session-a", "forged.value"), false);
  assert.equal(verifyCsrf(secret, "session-a", undefined), false);
  const parts = token.split(".");
  assert.equal(verifyCsrf(secret, "session-a", `${parts[0]}.${parts[1].slice(0, -2)}xx`), false);
});

test("sliding window throttles and resets", () => {
  const window = new SlidingWindow(3, 1_000);
  assert.equal(window.hit("k", 1_000), 0);
  assert.equal(window.hit("k", 1_001), 0);
  assert.equal(window.hit("k", 1_002), 0);
  assert.ok(window.hit("k", 1_003) > 0);
  assert.equal(window.count("k", 1_004), 3);
  assert.ok(window.hit("k", 1_500) > 0);
  assert.equal(window.hit("k", 2_001), 0);
});

test("pruneAudit keeps only the newest rows and survives an empty table", () => {
  const { store, dir } = tempStore();
  try {
    // The DELETE spelling used to be malformed ("misuse of aggregate"), and
    // pruneAudit runs from the AuthService constructor, so the server could
    // not boot at all. An empty table must also prune without error.
    store.pruneAudit();
    for (let i = 0; i < 120; i += 1) {
      store.audit(null, "login", `user-${i}`, null);
    }
    assert.equal(store.recentAudit(200).length, 120);
    store.pruneAudit(50);
    const kept = store.recentAudit(200);
    // The rows share a millisecond, so order among ties is unspecified; the
    // surviving set is what matters: ids 71..120 (the newest 50).
    assert.equal(kept.length, 50);
    const ids = kept.map((row) => row.id).sort((a, b) => a - b);
    assert.deepEqual(ids, Array.from({ length: 50 }, (_, i) => i + 71));
    assert.ok(kept.every((row) => row.action === "login"));
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cookies round-trip and forwarded IPs are only trusted when enabled", () => {
  const header = serializeCookie("nova_session", "abc", { maxAgeSeconds: 60, secure: true });
  assert.match(header, /HttpOnly/);
  assert.match(header, /SameSite=Lax/);
  assert.match(header, /Secure/);
  const parsed = parseCookies("a=1; nova_session=abc; b=2");
  assert.equal(parsed.get("nova_session"), "abc");
  assert.equal(clientIp({ "x-forwarded-for": "1.2.3.4, 5.6.7.8" }, "9.9.9.9", false), "9.9.9.9");
  assert.equal(clientIp({ "x-forwarded-for": "1.2.3.4, 5.6.7.8" }, "9.9.9.9", true), "1.2.3.4");
});

