import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { HttpError } from "../http.ts";
import { loadPersona, resolvePersona, savePersona } from "./store.ts";

const defaults = { displayName: "there", persona: "instance instructions" };

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "nova-persona-"));
}

test("an account with no profile falls back to the instance config", async () => {
  const dir = tempDir();
  try {
    assert.equal(await loadPersona(dir), undefined);
    assert.deepEqual(resolvePersona(defaults), {
      displayName: "there",
      instructions: "instance instructions",
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a saved profile overrides both fields and survives a reload", async () => {
  const dir = tempDir();
  try {
    await savePersona(dir, { displayName: "Avery", instructions: "Be brief." });
    const reloaded = await loadPersona(dir);
    assert.equal(reloaded?.displayName, "Avery");
    assert.equal(reloaded?.instructions, "Be brief.");
    assert.deepEqual(resolvePersona(defaults, reloaded), {
      displayName: "Avery",
      instructions: "Be brief.",
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("blank fields clear back to the instance default", async () => {
  const dir = tempDir();
  try {
    await savePersona(dir, { displayName: "Avery", instructions: "Be brief." });
    await savePersona(dir, { displayName: "   ", instructions: "" });
    assert.deepEqual(resolvePersona(defaults, await loadPersona(dir)), {
      displayName: "there",
      instructions: "instance instructions",
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("over-long input is rejected and leaves the previous profile alone", async () => {
  const dir = tempDir();
  try {
    await savePersona(dir, { displayName: "Avery" });
    await assert.rejects(
      () => savePersona(dir, { displayName: "x".repeat(49) }),
      (error: unknown) => error instanceof HttpError && error.status === 400,
    );
    await assert.rejects(
      () => savePersona(dir, { instructions: "x".repeat(4_001) }),
      (error: unknown) => error instanceof HttpError && error.status === 400,
    );
    assert.equal((await loadPersona(dir))?.displayName, "Avery");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a corrupt file is treated as unset instead of crashing the shard", async () => {
  const dir = tempDir();
  try {
    const { writeFileSync } = await import("node:fs");
    writeFileSync(join(dir, "persona.json"), "{not json", "utf8");
    assert.equal(await loadPersona(dir), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
