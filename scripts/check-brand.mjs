#!/usr/bin/env node
// Fails when the retired "aedot" name leaks back into product-facing files.
//
// The migration script is exempt on purpose: it has to name the legacy document
// kinds and the legacy database file in order to rename them.
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SKIP_DIRS = new Set([
  "node_modules",
  "data",
  "work",
  ".git",
  "dist",
  "build",
  "resources",
  "agent-failure-log",
]);
const SKIP_FILES = new Set([
  "scripts/migrate-nova.mjs",
  "scripts/migrate-desktop-data.mjs",
  "scripts/test-migrate.mjs",
  "scripts/check-brand.mjs",
]);
const TEXT_EXT = /\.(md|ts|tsx|js|mjs|cjs|json|html|css|webmanifest|yml|yaml|go|ps1|sh|env|example)$/i;
const BANNED = /\baedot\b/i;
// A line may opt out when it has to describe the legacy name itself.
const ALLOW = "brand-check:allow-legacy";

function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walk(join(dir, entry.name), out);
    } else if (TEXT_EXT.test(entry.name) || entry.name === ".env.example") {
      out.push(join(dir, entry.name));
    }
  }
  return out;
}

const problems = [];
let scanned = 0;

// The retired mark survived in places where the word "aedot" never appeared:
// the single-letter avatar and the favicon glyph. Catch those shapes directly.
const STRUCTURAL = [
  {
    file: "web/index.html",
    pattern: /class="(?:auth-mark|brand-mark)"[^>]*>\s*a\s*</i,
    message: "brand avatar still renders the retired letter",
  },
  {
    file: "web/favicon.svg",
    pattern: />\s*a\s*</i,
    message: "favicon still renders the retired letter",
  },
];

for (const file of walk(root)) {
  const rel = relative(root, file).replaceAll("\\", "/");
  if (SKIP_FILES.has(rel)) continue;
  scanned += 1;
  const text = readFileSync(file, "utf8");
  const lines = text.split(/\r?\n/);
  lines.forEach((line, index) => {
    if (line.includes(ALLOW)) return;
    if (BANNED.test(line)) problems.push(`${rel}:${index + 1}: ${line.trim()}`);
  });
  for (const rule of STRUCTURAL) {
    if (rule.file === rel && rule.pattern.test(text)) problems.push(`${rel}: ${rule.message}`);
  }
}

if (problems.length > 0) {
  console.error(`Retired brand name "aedot" found in ${problems.length} place(s):`);
  for (const problem of problems) console.error(`  ${problem}`);
  process.exit(1);
}

console.log(`Scanned ${scanned} files; the product name is nova everywhere.`);
