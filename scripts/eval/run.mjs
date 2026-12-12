#!/usr/bin/env node
/**
 * Runs the versioned acceptance suites and writes one JSON report.
 *
 * The report is the gate: a suite only passes when the process exits zero and
 * every named critical assertion appears exactly once as a PASS line. A
 * missing, duplicated or failed assertion fails the suite even if every other
 * check in that file passed.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { DATASET_VERSION, suites, commonFixtures } from "./cases.mjs";

const args = process.argv.slice(2);
function argValue(name, fallback) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : fallback;
}

const root = resolve(argValue("--root", process.cwd()));
const outPath = resolve(argValue("--out", join(root, ".nova-verify-evidence", "eval.json")));
const suiteTimeoutMs = Number(argValue("--timeout-ms", "900000"));
const selected = (argValue("--suites", "") || "")
  .split(",")
  .map((value) => value.trim())
  .filter(Boolean);
const manifestPath = fileURLToPath(new URL("./cases.mjs", import.meta.url));

if (!Number.isFinite(suiteTimeoutMs) || suiteTimeoutMs <= 0) {
  console.error("--timeout-ms must be a positive number");
  process.exit(2);
}

const known = new Set(suites.map((suite) => suite.id));
for (const id of selected) {
  if (!known.has(id)) {
    console.error(`unknown suite: ${id}`);
    process.exit(2);
  }
}

function sha256(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function parseChecks(text) {
  const passed = new Map();
  const failed = new Map();
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^(PASS|FAIL)\s{2}(.*?)\s{2}\(/);
    if (!match) continue;
    const bucket = match[1] === "PASS" ? passed : failed;
    const name = match[2];
    bucket.set(name, (bucket.get(name) ?? 0) + 1);
  }
  return { passed, failed };
}

function runSuite(suite) {
  return new Promise((resolveRun) => {
    const startedAt = Date.now();
    const child = spawn(process.execPath, [...suite.args, suite.file], {
      cwd: root,
      env: { ...process.env, NOVA_EVAL_SUITE: suite.id },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    let timedOut = false;
    const collect = (chunk) => {
      const text = chunk.toString();
      if (output.length < 8_000_000) output += text;
      process.stdout.write(text);
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, suiteTimeoutMs);

    child.on("error", (error) => {
      clearTimeout(timer);
      resolveRun({
        suite,
        exitCode: null,
        timedOut,
        output,
        durationMs: Date.now() - startedAt,
        error: error.message,
      });
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolveRun({
        suite,
        exitCode: code,
        signal,
        timedOut,
        output,
        durationMs: Date.now() - startedAt,
        error: undefined,
      });
    });
  });
}

function evaluateRun(run) {
  const { passed, failed } = parseChecks(run.output);
  const required = run.suite.required.map((name) => {
    const pass = passed.get(name) ?? 0;
    const fail = failed.get(name) ?? 0;
    let status = "passed";
    if (fail > 0) status = "failed";
    else if (pass === 0) status = "missing";
    else if (pass > 1) status = "duplicated";
    return { name, status, pass, fail };
  });
  const checks = {
    passed: [...passed.values()].reduce((total, value) => total + value, 0),
    failed: [...failed.values()].reduce((total, value) => total + value, 0),
  };
  const requiredPassed = required.every((item) => item.status === "passed");
  const exitOk = run.exitCode === 0 && !run.timedOut && !run.error;
  const passedSuite = exitOk && requiredPassed && checks.passed > 0;
  let failure;
  if (run.timedOut) failure = `timed out after ${suiteTimeoutMs} ms`;
  else if (run.error) failure = run.error;
  else if (run.exitCode !== 0) failure = `exit code ${run.exitCode}`;
  else if (!requiredPassed) failure = "a required assertion is missing, duplicated or failed";
  else if (checks.passed === 0) failure = "no PASS assertion was parsed";
  return {
    id: run.suite.id,
    file: run.suite.file,
    coverage: run.suite.coverage,
    durationMs: run.durationMs,
    exitCode: run.exitCode,
    timedOut: run.timedOut,
    checks,
    required,
    passed: passedSuite,
    ...(failure ? { failure } : {}),
  };
}

const chosen = suites.filter((suite) => selected.length === 0 || selected.includes(suite.id));
const startedAt = Date.now();
const reportSuites = [];
for (const suite of chosen) {
  const platformOk = !suite.platforms || suite.platforms.includes(process.platform);
  if (!platformOk) {
    console.log(`\n===== eval: ${suite.id} (skipped on ${process.platform}) =====`);
    reportSuites.push({
      id: suite.id,
      file: suite.file,
      coverage: suite.coverage,
      durationMs: 0,
      exitCode: null,
      timedOut: false,
      checks: { passed: 0, failed: 0 },
      required: suite.required.map((name) => ({ name, status: "skipped", pass: 0, fail: 0 })),
      skipped: true,
      passed: true,
    });
    continue;
  }
  console.log(`\n===== eval: ${suite.id} (${suite.file}) =====`);
  const attempts = 1 + Math.max(0, suite.retries ?? 0);
  let evaluated;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    if (attempt > 1) console.log(`\n----- eval retry: ${suite.id} (attempt ${attempt}/${attempts}) -----`);
    evaluated = evaluateRun(await runSuite(suite));
    evaluated.attempts = attempt;
    if (evaluated.passed) break;
  }
  if (evaluated.attempts > 1) evaluated.retried = true;
  reportSuites.push(evaluated);
}

const finishedAt = Date.now();
const failedSuites = reportSuites.filter((suite) => !suite.passed && !suite.skipped);
const skippedSuites = reportSuites.filter((suite) => suite.skipped);
const requiredTotal = reportSuites.reduce((total, suite) => total + suite.required.length, 0);
const requiredPassed = reportSuites.reduce(
  (total, suite) => total + suite.required.filter((item) => item.status === "passed").length,
  0,
);
const requiredSkipped = reportSuites.reduce(
  (total, suite) => total + suite.required.filter((item) => item.status === "skipped").length,
  0,
);
const report = {
  schema: "nova.eval.v1",
  datasetVersion: DATASET_VERSION,
  manifest: { path: manifestPath, sha256: sha256(manifestPath) },
  partialRun: selected.length > 0,
  environment: { node: process.version, platform: process.platform, arch: process.arch, root },
  startedAt,
  finishedAt,
  durationMs: finishedAt - startedAt,
  fixtures: Object.fromEntries(
    commonFixtures.map((path) => [path, sha256(join(root, path))]),
  ),
  suites: reportSuites.map((suite) => ({
    ...suite,
    sha256: sha256(join(root, suite.file)),
  })),
  totals: {
    suites: reportSuites.length,
    passed: reportSuites.length - failedSuites.length - skippedSuites.length,
    failed: failedSuites.length,
    skipped: skippedSuites.length,
    checks: {
      passed: reportSuites.reduce((total, suite) => total + suite.checks.passed, 0),
      failed: reportSuites.reduce((total, suite) => total + suite.checks.failed, 0),
    },
    required: {
      total: requiredTotal,
      passed: requiredPassed,
      skipped: requiredSkipped,
      failed: requiredTotal - requiredPassed - requiredSkipped,
    },
  },
  passed: failedSuites.length === 0,
};

mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
console.log(`\neval ${report.passed ? "PASS" : "FAIL"} · ${report.totals.passed}/${report.totals.suites} suites passed · ${report.totals.skipped} skipped · ${requiredPassed}/${requiredTotal - requiredSkipped} critical assertions · ${outPath}`);
if (failedSuites.length > 0) {
  for (const suite of failedSuites) {
    const bad = suite.required.filter((item) => item.status !== "passed").map((item) => `${item.name}:${item.status}`);
    console.log(`  ${suite.id}: ${suite.failure}${bad.length > 0 ? ` (${bad.join(", ")})` : ""}`);
  }
}
process.exitCode = report.passed ? 0 : 1;