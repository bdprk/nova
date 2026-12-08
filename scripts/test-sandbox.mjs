/**
 * Real sandbox round trip.
 *
 * When `NOVA_SANDBOX=opensandbox` and a control plane answers at
 * `NOVA_SANDBOX_SERVER`, this runs a command through nova's own provider and
 * asserts three things that a unit test cannot: the command runs, a file it
 * writes lands in the host workspace, and an uploaded file is readable inside
 * the container. Without a control plane it skips, so the suite still runs on a
 * laptop.
 *
 *   NOVA_SANDBOX=opensandbox NOVA_SANDBOX_SERVER=127.0.0.1:18080 \
 *   NOVA_SANDBOX_API_KEY=... node scripts/test-sandbox.mjs
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OpenSandboxProvider } from "../src/sandbox/opensandbox.ts";

const server = process.env.NOVA_SANDBOX_SERVER ?? "";
if ((process.env.NOVA_SANDBOX ?? "") !== "opensandbox" || server.length === 0) {
  console.log("SKIP  no OpenSandbox control plane configured (set NOVA_SANDBOX_SERVER).");
  process.exit(0);
}

const results = [];
function check(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}  (${JSON.stringify(actual)} vs ${JSON.stringify(expected)})`);
}

// The control plane only accepts host paths under `allowed_host_paths`, so a
// temp dir works on a laptop but not on a box locked to the real workspace.
// `NOVA_SANDBOX_WORKSPACE` (or the server's own `NOVA_WORKSPACE`) points the
// run at an allowed path; the scratch dir inside it is removed afterwards, so
// the test never leaves files in the user's workspace.
const configuredWorkspace = process.env.NOVA_SANDBOX_WORKSPACE || process.env.NOVA_WORKSPACE || "";
const workspace =
  configuredWorkspace.length > 0
    ? join(configuredWorkspace, `.sandbox-test-${process.pid}-${Date.now()}`)
    : mkdtempSync(join(tmpdir(), "nova-sandbox-ws-"));
mkdirSync(workspace, { recursive: true });
let fatal;
const provider = new OpenSandboxProvider({
  workspaceDir: workspace,
  settings: {
    mode: "opensandbox",
    image: process.env.NOVA_SANDBOX_IMAGE ?? "alpine:3.20",
    network: "deny",
    timeoutSeconds: 300,
    server,
    apiKey: process.env.NOVA_SANDBOX_API_KEY,
  },
});

try {
  const probe = await provider.probe();
  check("the control plane answers", probe.ok, true);
  if (!probe.ok) throw new Error(probe.detail);

  const run = await provider.run({
    command: "cat uploaded.txt && echo written-by-sandbox > from-sandbox.txt",
    cwd: "",
    timeoutMs: 120_000,
    files: [{ path: "uploaded.txt", data: Buffer.from("hello-from-nova") }],
  });
  check("the command exits cleanly", run.exitCode, 0);
  check("an uploaded file is readable in the container", run.stdout.includes("hello-from-nova"), true);
  check("no timeout is reported", run.timedOut, false);

  const hostCopy = readFileSync(join(workspace, "from-sandbox.txt"), "utf8").trim();
  check("a file written in the container reaches the host workspace", hostCopy, "written-by-sandbox");
} catch (error) {
  fatal = error instanceof Error ? error.message : String(error);
  console.error("FATAL", fatal);
  process.exitCode = 1;
} finally {
  rmSync(workspace, { recursive: true, force: true });
  const failed = results.filter((entry) => !entry.ok).length;
  if (failed > 0 && process.exitCode === undefined) process.exitCode = 1;
  // A thrown error is a failure even when every earlier assertion passed, so
  // the summary must not read as green.
  if (fatal !== undefined) {
    console.log(`\nFAILED after ${results.length - failed}/${results.length} checks: ${fatal}`);
  } else {
    console.log(`\n${results.length - failed}/${results.length} checks passed`);
  }
}
