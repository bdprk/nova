#!/usr/bin/env node
// Fails when a Markdown file links to a local path that does not exist.
// Remote links and pure anchors are ignored: this only guards the repository.
import { readdirSync, readFileSync, existsSync, statSync } from "node:fs";
import { dirname, join, resolve, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SKIP_DIRS = new Set(["node_modules", "data", "work", ".git", "dist", "build", "agent-failure-log"]);

function markdownFiles(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      markdownFiles(join(dir, entry.name), out);
    } else if (entry.name.endsWith(".md")) {
      out.push(join(dir, entry.name));
    }
  }
  return out;
}

const linkPattern = /!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
const problems = [];
let checked = 0;

for (const file of markdownFiles(root)) {
  const text = readFileSync(file, "utf8");
  for (const match of text.matchAll(linkPattern)) {
    const target = match[1];
    if (/^(https?:|mailto:|#|tel:)/i.test(target)) continue;
    const clean = target.split("#")[0].split("?")[0];
    if (!clean) continue;
    checked += 1;
    const resolved = resolve(dirname(file), decodeURIComponent(clean));
    if (!existsSync(resolved)) {
      problems.push(`${relative(root, file)} -> ${target}`);
    } else if (statSync(resolved).isDirectory() && !existsSync(join(resolved, "README.md"))) {
      problems.push(`${relative(root, file)} -> ${target} (directory without README.md)`);
    }
  }
}

if (problems.length > 0) {
  console.error(`Broken local links (${problems.length}):`);
  for (const problem of problems) console.error(`  ${problem}`);
  process.exit(1);
}

console.log(`Checked ${checked} local links across the docs; all resolve.`);
