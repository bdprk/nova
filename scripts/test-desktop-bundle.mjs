/**
 * Check that the packaged desktop app carries its whole production closure.
 *
 * pi-ai imports provider SDKs lazily, so a bundle that misses `openai` or
 * `partial-json` still shows a window and only fails when a real turn starts.
 * A hand-picked module list shipped exactly that bug: the dev build booted by
 * walking up into the repository's node_modules, while an installed copy died
 * with ERR_MODULE_NOT_FOUND. This reads the lockfile's non-dev packages and
 * checks they exist next to the bundled backend.
 *
 * Skips with exit 0 when desktop/resources/app has not been synced yet; run
 * `powershell desktop/sync-app.ps1` (or `bash desktop/sync-app.sh`) first.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = process.cwd();
const app = join(root, "desktop", "resources", "app");
if (!existsSync(join(app, "node_modules"))) {
  console.log("SKIP  desktop/resources/app is not synced; run sync-app first.");
  process.exit(0);
}

const lock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8"));
// Optional packages for other platforms are recorded in the lockfile but not
// installed; compare against what is actually present in the source tree.
const expected = Object.entries(lock.packages ?? {})
  .filter(([path, meta]) => path.startsWith("node_modules/") && meta.dev !== true && meta.link !== true)
  .map(([path]) => path)
  .filter((path) => existsSync(join(root, path)));
const missing = expected.filter((path) => !existsSync(join(app, path)));
const checks = [
  ["openai", "the OpenAI provider SDK"],
  ["partial-json", "pi-ai's streaming JSON parser"],
  ["@anthropic-ai/sdk", "the Anthropic provider SDK"],
  ["standardwebhooks", "the Anthropic signature verifier"],
  ["@google/genai", "the Google provider SDK"],
  ["grammy", "the Telegram channel SDK"],
  ["discord.js", "the Discord channel SDK"],
  ["baileys", "the WhatsApp channel SDK"],
  ["@earendil-works/pi-codemode", "the Code Mode sandbox"],
  ["quickjs-wasi", "the QuickJS WASI runtime"],
];
let failed = 0;
for (const [path, label] of checks) {
  const ok = existsSync(join(app, "node_modules", path));
  console.log(`${ok ? "PASS" : "FAIL"}  ${label} (${path})`);
  if (!ok) failed += 1;
}
console.log(`${expected.length - missing.length}/${expected.length} production packages present`);
if (missing.length > 0) {
  console.log(`missing: ${missing.slice(0, 8).join(", ")}${missing.length > 8 ? " …" : ""}`);
  failed += 1;
}
process.exit(failed > 0 ? 1 : 0);