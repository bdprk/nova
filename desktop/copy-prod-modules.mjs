#!/usr/bin/env node
/**
 * Copy the production dependency tree into the desktop app bundle.
 *
 * The installer ships its own Node runtime dependencies next to the backend.
 * Copying a hand-picked list (the first version of sync-app) left pi-ai's
 * lazy provider imports (openai, partial-json) and the channel SDKs out of the
 * bundle: it only booted on this machine because Node walked up into the
 * repository's node_modules. Installed elsewhere, the backend died with
 * ERR_MODULE_NOT_FOUND before /api/health answered.
 *
 * The lockfile already records the full tree. Entries with `dev: true` are
 * reachable only from devDependencies; every other installed package is
 * copied, preserving its real relative path (including nested version
 * conflicts). Copying a package directory recursively includes its nested
 * node_modules, so descendants are skipped to avoid duplicate trees.
 *
 * Usage: node desktop/copy-prod-modules.mjs <app-dir>
 */
import { cpSync, existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const app = resolve(process.argv[2] ?? join(root, "desktop", "resources", "app"));
const lock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8"));
if (!lock.packages) {
  throw new Error("package-lock.json has no packages map; run npm install");
}

const depth = (path) => path.split("/").length;
const candidates = Object.entries(lock.packages)
  .filter(([path, meta]) => path.startsWith("node_modules/") && meta.dev !== true && meta.link !== true)
  .map(([path]) => path)
  .filter((path) => existsSync(join(root, path)))
  .sort((a, b) => depth(a) - depth(b) || a.localeCompare(b));

const copied = [];
for (const path of candidates) {
  // A copied parent already carries its nested node_modules.
  if (copied.some((parent) => path === parent || path.startsWith(`${parent}/`))) continue;
  cpSync(join(root, path), join(app, path), { recursive: true, force: true });
  copied.push(path);
}

console.log(`copied ${copied.length} production packages into ${app}`);