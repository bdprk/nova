import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { adoptLegacyShard } from "./legacy-adopt.ts";
import type { NovaConfig } from "./config.ts";

const USER_ID = "a".repeat(32);
const OTHER_ID = "b".repeat(32);

function configIn(dir: string): NovaConfig {
  return { dataDir: dir, workspaceDir: join(dir, "workspace") } as NovaConfig;
}

function legacyInstall(): string {
  const dir = mkdtempSync(join(tmpdir(), "nova-adopt-"));
  writeFileSync(join(dir, "nova.sqlite"), "db");
  writeFileSync(join(dir, "policy.json"), "{}");
  mkdirSync(join(dir, "workspace"));
  writeFileSync(join(dir, "workspace", "note.md"), "hello");
  return dir;
}

test("a single-agent install moves into the first account", () => {
  const dir = legacyInstall();
  try {
    const result = adoptLegacyShard(configIn(dir), USER_ID);
    assert.equal(result.adopted, true);
    assert.ok(result.moved.includes("nova.sqlite"));
    const shard = join(dir, "users", USER_ID);
    assert.equal(existsSync(join(shard, "nova.sqlite")), true);
    assert.equal(existsSync(join(shard, "workspace", "note.md")), true);
    assert.equal(existsSync(join(dir, "nova.sqlite")), false);
    assert.equal(existsSync(join(dir, "workspace")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a second account never claims the legacy files", () => {
  const dir = legacyInstall();
  try {
    adoptLegacyShard(configIn(dir), USER_ID);
    writeFileSync(join(dir, "nova.sqlite"), "second db");
    const result = adoptLegacyShard(configIn(dir), OTHER_ID);
    assert.equal(result.adopted, false);
    assert.equal(existsSync(join(dir, "nova.sqlite")), true);
    assert.equal(existsSync(join(dir, "users", OTHER_ID)), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a marker stops a later account from adopting after the first is removed", () => {
  const dir = legacyInstall();
  try {
    adoptLegacyShard(configIn(dir), USER_ID);
    rmSync(join(dir, "users", USER_ID), { recursive: true, force: true });
    writeFileSync(join(dir, "nova.sqlite"), "orphan");
    const result = adoptLegacyShard(configIn(dir), OTHER_ID);
    assert.equal(result.adopted, false);
    assert.equal(readdirSync(join(dir, "users")).length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a fresh install has nothing to adopt and writes no marker", () => {
  const dir = mkdtempSync(join(tmpdir(), "nova-adopt-"));
  try {
    const result = adoptLegacyShard(configIn(dir), USER_ID);
    assert.equal(result.adopted, false);
    assert.equal(existsSync(join(dir, ".legacy-adopted")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an existing empty shard directory is filled, not skipped", () => {
  const dir = legacyInstall();
  try {
    mkdirSync(join(dir, "users", USER_ID, "workspace"), { recursive: true });
    const result = adoptLegacyShard(configIn(dir), USER_ID);
    assert.equal(result.adopted, true);
    assert.equal(existsSync(join(dir, "users", USER_ID, "workspace", "note.md")), true);
    assert.equal(existsSync(join(dir, "users", USER_ID, "nova.sqlite")), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
