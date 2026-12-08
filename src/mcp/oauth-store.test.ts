import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { FileOAuthStore } from "./oauth-store.ts";

async function withDirectory(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "nova-oauth-"));
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("tokens round-trip through the account directory", async () => {
  await withDirectory(async (directory) => {
    const store = new FileOAuthStore(join(directory, "nested"), "linear");
    assert.equal(await store.load(), undefined);
    await store.save({
      serverUrl: "https://mcp.example.com/mcp",
      tokens: { access_token: "at", token_type: "Bearer", refresh_token: "rt" },
      tokensExpireAt: 1234,
    });
    const loaded = await store.load();
    assert.equal(loaded?.tokens?.access_token, "at");
    assert.equal(loaded?.tokensExpireAt, 1234);
  });
});

test("server names are made safe for the filesystem", async () => {
  await withDirectory(async (directory) => {
    const store = new FileOAuthStore(directory, "../../evil name");
    await store.save({ serverUrl: "https://example.com" });
    const text = await readFile(join(directory, "______evil_name.json"), "utf8");
    assert.match(text, /https:\/\/example\.com/);
  });
});

test("the refresh lock is exclusive", async () => {
  await withDirectory(async (directory) => {
    const store = new FileOAuthStore(directory, "linear", { lockWaitMs: 300, lockPollMs: 10 });
    let release: (() => void) | undefined;
    const held = store.withRefreshLock(async () => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return "first";
    });
    while (release === undefined) await new Promise((resolve) => setTimeout(resolve, 5));
    await assert.rejects(store.withRefreshLock(async () => "second"), /refreshing these MCP credentials/);
    release();
    assert.equal(await held, "first");
    assert.equal(await store.withRefreshLock(async () => "third"), "third");
  });
});

test("a stale lock file is reclaimed", async () => {
  await withDirectory(async (directory) => {
    const store = new FileOAuthStore(directory, "linear", { lockStaleMs: 1_000 });
    await store.save({ serverUrl: "https://example.com" });
    const lockPath = join(directory, "linear.json.lock");
    await writeFile(lockPath, "99999 0", "utf8");
    const old = new Date(Date.now() - 60_000);
    const { utimes } = await import("node:fs/promises");
    await utimes(lockPath, old, old);
    assert.equal(await store.withRefreshLock(async () => "ok"), "ok");
    await assert.rejects(stat(lockPath), /ENOENT/);
  });
});
