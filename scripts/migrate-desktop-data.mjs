#!/usr/bin/env node
// Copies a pre-rename desktop install's data into the nova data directory.
//
// The Windows desktop build used to keep its state in
// %LOCALAPPDATA%\aedot\data. nova reads %LOCALAPPDATA%\nova\data, so an existing
// install would otherwise start empty. This copies (never moves) the directory
// and then rewrites the legacy document kinds in the copied database.
//
// Usage:
//   node scripts/migrate-desktop-data.mjs [--dry-run] [--force]
//
// --dry-run  print what would happen
// --force    overwrite an existing %LOCALAPPDATA%\nova\data
import { cpSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const force = args.includes("--force");

const local = process.env.LOCALAPPDATA;
if (!local) {
  console.error("LOCALAPPDATA is not set; this script only migrates a Windows desktop install.");
  process.exit(1);
}

// brand-check:allow-legacy
const legacy = join(local, "aedot", "data");
const current = join(local, "nova", "data");

if (!existsSync(legacy)) {
  console.log(`no legacy desktop data at ${legacy}; nothing to migrate`);
  process.exit(0);
}
if (existsSync(current) && readdirSync(current).length > 0 && !force) {
  console.log(`${current} already has data; pass --force to overwrite it`);
  process.exit(0);
}

console.log(`${dryRun ? "[dry-run] " : ""}copy ${legacy} -> ${current}`);
if (dryRun) process.exit(0);

mkdirSync(current, { recursive: true });
cpSync(legacy, current, { recursive: true, force: true });

const migrated = spawnSync(process.execPath, [join(root, "scripts", "migrate-nova.mjs"), current], {
  stdio: "inherit",
});
if (migrated.status !== 0) process.exit(migrated.status ?? 1);

console.log(`done; nova will read ${current}`);
