import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { HttpError } from "../http.ts";
import { readRuntimeSettings, runtimeSettingsPath, writeRuntimeSettings } from "./settings.ts";

/**
 * The runtime file is operator state outside the data directory. These tests
 * hold the two properties that make it safe: relative paths are refused, and a
 * corrupt file degrades to defaults instead of stopping the server.
 */

function withTempFile(run: (path: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "nova-runtime-"));
  const path = join(dir, "runtime.json");
  const previous = process.env.NOVA_RUNTIME_SETTINGS_PATH;
  process.env.NOVA_RUNTIME_SETTINGS_PATH = path;
  try {
    assert.equal(runtimeSettingsPath(), path);
    run(path);
  } finally {
    if (previous === undefined) delete process.env.NOVA_RUNTIME_SETTINGS_PATH;
    else process.env.NOVA_RUNTIME_SETTINGS_PATH = previous;
    rmSync(dir, { recursive: true, force: true });
  }
}

test("runtime settings accept absolute paths and survive a read", () => {
  withTempFile((path) => {
    const dataDir = resolve(path, "..", "data");
    const workspaceDir = resolve(path, "..", "workspace");
    const saved = writeRuntimeSettings({ dataDir, workspaceDir });
    assert.deepEqual(saved, { dataDir, workspaceDir });
    assert.deepEqual(readRuntimeSettings(), { dataDir, workspaceDir });
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { dataDir, workspaceDir });
  });
});

test("runtime settings refuse a relative path", () => {
  withTempFile(() => {
    assert.throws(
      () => writeRuntimeSettings({ dataDir: "data" }),
      (error: unknown) => error instanceof HttpError && error.status === 400,
    );
  });
});

test("runtime settings treat blanks as absent rather than clearing", () => {
  withTempFile(() => {
    assert.deepEqual(writeRuntimeSettings({ dataDir: "   " }), {});
    assert.deepEqual(readRuntimeSettings(), {});
  });
});

test("a path that is not a directory is refused before the file is written", () => {
  withTempFile((path) => {
    const blocker = join(dirname(path), "blocker");
    writeFileSync(blocker, "a file", "utf8");
    assert.throws(
      () => writeRuntimeSettings({ dataDir: blocker }),
      (error: unknown) => error instanceof HttpError && error.status === 400,
    );
    assert.deepEqual(readRuntimeSettings(), {});
  });
});

test("a corrupt runtime file degrades to defaults", () => {
  withTempFile((path) => {
    writeFileSync(path, "{ not json", "utf8");
    assert.deepEqual(readRuntimeSettings(), {});
  });
});