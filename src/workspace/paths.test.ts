import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { listDirectory, moveEntry, removeEntry, resolveSafe } from "./paths.ts";

async function workspace(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "nova-ws-"));
  await mkdir(join(root, "notes"), { recursive: true });
  await writeFile(join(root, "notes", "a.md"), "alpha");
  await writeFile(join(root, "readme.md"), "hello");
  return root;
}

test("relative paths resolve inside the workspace", async () => {
  const root = await workspace();
  try {
    assert.equal(await resolveSafe(root, "notes/a.md", true), join(await realOf(root), "notes", "a.md"));
    assert.equal(await resolveSafe(root, "", true), await realOf(root));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("traversal, absolute paths and missing targets are rejected", async () => {
  const root = await workspace();
  try {
    await assert.rejects(() => resolveSafe(root, "../escape", false), /escapes the workspace/);
    await assert.rejects(() => resolveSafe(root, "notes/../../escape", false), /escapes the workspace/);
    await assert.rejects(() => resolveSafe(root, "/etc/passwd", false), /relative to the workspace/);
    await assert.rejects(() => resolveSafe(root, "C:\\Windows\\win.ini", false), /relative to the workspace/);
    await assert.rejects(() => resolveSafe(root, "nope.md", true));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a symlink that points outside the workspace is refused", async () => {
  const root = await workspace();
  const outside = await mkdtemp(join(tmpdir(), "nova-outside-"));
  try {
    await writeFile(join(outside, "secret.txt"), "secret");
    await symlink(outside, join(root, "link"), "junction").catch(() => undefined);
    await assert.rejects(() => resolveSafe(root, "link/secret.txt", true), /escapes the workspace/);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("listing is one level, dirs first, with slash-separated relative paths", async () => {
  const root = await workspace();
  try {
    const rows = await listDirectory(root, "");
    assert.deepEqual(rows.map((row) => `${row.type}:${row.path}`), ["dir:notes", "file:readme.md"]);
    assert.equal(rows[1]?.size, 5);
    assert.ok((rows[1]?.updatedAt ?? 0) > 0);
    const nested = await listDirectory(root, "notes");
    assert.deepEqual(nested.map((row) => row.path), ["notes/a.md"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("listing skips build and dependency folders", async () => {
  const root = await workspace();
  try {
    await mkdir(join(root, "node_modules"), { recursive: true });
    await writeFile(join(root, "node_modules", "x.js"), "x");
    const rows = await listDirectory(root, "");
    assert.equal(rows.some((row) => row.name === "node_modules"), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a file can be renamed, but never over an existing path", async () => {
  const root = await workspace();
  try {
    await moveEntry(root, "readme.md", "notes/renamed.md");
    const rows = await listDirectory(root, "notes");
    assert.deepEqual(rows.map((row) => row.name), ["a.md", "renamed.md"]);
    await assert.rejects(() => moveEntry(root, "notes/a.md", "notes/renamed.md"), /already exists/);
    await assert.rejects(() => moveEntry(root, "../escape.md", "x.md"), /escapes the workspace/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a populated folder needs an explicit recursive delete", async () => {
  const root = await workspace();
  try {
    await assert.rejects(() => removeEntry(root, "notes", false), /not empty/);
    const removed = await removeEntry(root, "notes", true);
    assert.deepEqual(removed, { path: "notes", type: "dir" });
    assert.deepEqual((await listDirectory(root, "")).map((row) => row.name), ["readme.md"]);
    await assert.rejects(() => removeEntry(root, "", true), /required/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

async function realOf(path: string): Promise<string> {
  const { realpath } = await import("node:fs/promises");
  return realpath(path);
}
