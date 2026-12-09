import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { HttpError } from "../http.ts";

/**
 * Operator-level runtime paths, stored outside the data directory on purpose.
 *
 * The data directory cannot hold the setting that says where the data directory
 * is: pointing nova at a fresh folder would leave the old folder (and the
 * setting) behind. A small JSON file under the home directory survives that
 * move, so the choice is made once and applies at the next start.
 *
 * Only absolute paths are accepted. A relative path would resolve against
 * whatever directory the process happened to start in, and a supervisor change
 * would silently move every table.
 */

export type RuntimeSettings = {
  dataDir?: string;
  workspaceDir?: string;
};

export const RUNTIME_SETTING_KEYS = {
  dataDir: "runtime.dataDir",
  workspaceDir: "runtime.workspaceDir",
} as const;

/** The file is deliberately tiny and stable; a human may edit it by hand. */
export function runtimeSettingsPath(): string {
  // The test suite points this at a temp file; production always uses the home
  // directory, because the path cannot live inside the data directory it sets.
  return process.env.NOVA_RUNTIME_SETTINGS_PATH ?? join(homedir(), ".nova", "runtime.json");
}

export function readRuntimeSettings(): RuntimeSettings {
  const path = runtimeSettingsPath();
  if (!existsSync(path)) return {};
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const record = parsed as Record<string, unknown>;
    return {
      ...(validPath(record.dataDir) ? { dataDir: record.dataDir } : {}),
      ...(validPath(record.workspaceDir) ? { workspaceDir: record.workspaceDir } : {}),
    };
  } catch {
    // A corrupt file must not stop the server from booting with defaults.
    return {};
  }
}

export function writeRuntimeSettings(body: Record<string, unknown>): RuntimeSettings {
  const dataDir = parsePath(body.dataDir, "dataDir");
  const workspaceDir = parsePath(body.workspaceDir, "workspaceDir");
  const next: RuntimeSettings = {
    ...(dataDir ? { dataDir } : {}),
    ...(workspaceDir ? { workspaceDir } : {}),
  };
  const path = runtimeSettingsPath();
  try {
    // Prove bouth targets are usable before the setting is written: a typo in
    // the data directory must fail the save, not the next boot (when the old
    // directory, and the UI to fix it, are already gone).
    if (next.dataDir) ensureDirectory(next.dataDir, "dataDir");
    if (next.workspaceDir) ensureDirectory(next.workspaceDir, "workspaceDir");
    mkdirSync(dirname(path), { recursive: true });
    // Write beside the target then rename: a crash mid-write leaves the previous
    // file intact rather than a truncated one the next start cannot parse.
    const temporary = `${path}.tmp`;
    writeFileSync(temporary, JSON.stringify(next, null, 2), "utf8");
    renameSync(temporary, path);
  } catch (error) {
    // A permission problem is the operator's to fix; answer 400 with the path
    // rather than a raw 500, and never leave a half-written temp behind.
    throw new HttpError(
      400,
      `could not write ${path}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return next;
}

function ensureDirectory(path: string, label: string): void {
  try {
    mkdirSync(path, { recursive: true });
    if (!statSync(path).isDirectory()) throw new Error("that path is a file");
  } catch (error) {
    throw new HttpError(
      400,
      `${label} is not a usable directory: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function parsePath(value: unknown, name: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new HttpError(400, `${name} must be a string`);
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  if (trimmed.length > 1_024) throw new HttpError(400, `${name} is too long`);
  if (!isAbsolute(trimmed)) throw new HttpError(400, `${name} must be an absolute path`);
  if (trimmed.includes("\u0000")) throw new HttpError(400, `${name} contains an invalid character`);
  return trimmed;
}

function validPath(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && isAbsolute(value);
}