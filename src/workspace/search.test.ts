import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { searchWorkspace } from "./search.ts";

async function workspace(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "nova-search-"));
  await mkdir(join(root, "notes"), { recursive: true });
  await writeFile(join(root, "notes", "a.md"), "alpha\nBeta line\n");
  await writeFile(join(root, "readme.md"), "hello alpha\n");
  return root;
}

test("a literal search is case-insensitive and reports file, line and text", async () => {
  const root = await workspace();
  try {
    const result = await searchWorkspace(root, "ALPHA");
    assert.equal(result.matches.length, 2);
    assert.deepEqual(result.matches[0], { path: "notes/a.md", line: 1, text: "alpha" });
    assert.deepEqual(result.matches[1], { path: "readme.md", line: 1, text: "hello alpha" });
    assert.equal(result.filesScanned, 2);
    assert.equal(result.truncated, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a search can be scoped to one folder and bounded", async () => {
  const root = await workspace();
  try {
    const scoped = await searchWorkspace(root, "alpha", { dir: "notes" });
    assert.deepEqual(scoped.matches.map((match) => match.path), ["notes/a.md"]);
    const capped = await searchWorkspace(root, "alpha", { maxResults: 1 });
    assert.equal(capped.matches.length, 1);
    assert.equal(capped.truncated, true);
    assert.equal((await searchWorkspace(root, "   ")).matches.length, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a search cannot be pointed outside the workspace", async () => {
  const root = await workspace();
  try {
    await assert.rejects(() => searchWorkspace(root, "alpha", { dir: ".." }), /escapes the workspace/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
