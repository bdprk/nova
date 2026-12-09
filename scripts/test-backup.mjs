/**
 * Backup completeness test.
 *
 * A restore is only as good as the archive, and the archive used to hold just
 * the database and the workspace. This builds a fixture shaped exactly like a
 * real account shard, runs `deploy/backup.sh` against it, and asserts every
 * piece of state a restore needs is present: the SQLite copy (readable, not just
 * a file), the workspace, skills, MCP servers, channel bindings, and the root
 * channel tokens and policy.
 *
 *   node scripts/test-backup.mjs        (needs bash; skips otherwise)
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// GNU tar in Git Bash reads `C:\…` as a remote host name, so the script is
// exercised where it runs: on the Linux box, inside its deploy step.
if (process.platform === "win32") {
  console.log("SKIP  backup.sh is a POSIX script; run this on the server.");
  process.exit(0);
}

const bash = ["/usr/bin/bash", "/bin/bash", "D:\\DevTools\\Git\\bin\\bash.exe", "C:\\Program Files\\Git\\bin\\bash.exe"].find((path) => {
  try {
    execFileSync(path, ["-c", "exit 0"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
});
if (!bash) {
  console.log("SKIP  bash is not available; backup test not run.");
  process.exit(0);
}

const root = process.cwd();
const work = mkdtempSync(join(tmpdir(), "nova-backup-"));
const data = join(work, "data");
const backups = join(work, "backups");
const shard = join(data, "users", "u1");

const results = [];
function check(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}  (${JSON.stringify(actual)} vs ${JSON.stringify(expected)})`);
}

try {
  for (const dir of [join(shard, "workspace"), join(shard, "skills", "demo"), join(shard, "mcp"), join(shard, "channels"), join(data, "channels")]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(join(shard, "workspace", "notes.md"), "hello");
  writeFileSync(join(shard, "skills", "demo", "SKILL.md"), "# demo");
  writeFileSync(join(shard, "mcp", "servers.json"), '{"servers":[]}');
  writeFileSync(join(shard, "channels", "channels.json"), '{"owners":{"telegram":"42"}}');
  writeFileSync(join(data, "channels", "channels.json"), '{"channels":{"telegram":{"botToken":"SECRET"}}}');
  writeFileSync(join(data, "policy.json"), '{"rules":[]}');

  // A real SQLite file, so the snapshot path is exercised rather than copied.
  const node = process.execPath;
  execFileSync(node, [
    "-e",
    'const {DatabaseSync}=require("node:sqlite");const d=new DatabaseSync(process.argv[1]);d.exec("create table t(x text)");d.exec("insert into t values (\'kept\')");d.close();',
    join(shard, "nova.sqlite"),
  ]);
  execFileSync(node, [
    "-e",
    'const {DatabaseSync}=require("node:sqlite");const d=new DatabaseSync(process.argv[1]);d.exec("create table users(username text)");d.exec("insert into users values (\'tester\')");d.close();',
    join(data, "auth.sqlite"),
  ]);

  const run = spawnSync(bash, [join(root, "deploy", "backup.sh")], {
    env: { ...process.env, NOVA_DATA_DIR: data, BACKUP_DIR: backups, NODE_BIN: node },
    encoding: "utf8",
  });
  check("the backup script exits cleanly", run.status, 0);

  const archive = execFileSync(bash, ["-c", `ls -1t '${backups}'/shards-*.tar.gz | head -1`], { encoding: "utf8" }).trim();
  check("a shard archive is written", archive.endsWith(".tar.gz"), true);

  const outer = execFileSync(bash, ["-c", `tar tzf '${archive}'`], { encoding: "utf8" }).split("\n");
  check("the root channel tokens are archived", outer.some((line) => line.includes("root-") && line.endsWith("channels/channels.json")), true);
  check("the root policy is archived", outer.some((line) => line.endsWith("root-") && line.endsWith("policy.json")) || outer.some((line) => line.includes("root-") && line.endsWith("policy.json")), true);
  check("the shard database copy is archived", outer.some((line) => line.endsWith("u1.sqlite")), true);

  const stateEntry = outer.find((line) => line.endsWith("u1-state.tar.gz"));
  check("the shard state tar is archived", Boolean(stateEntry), true);

  const extractDir = join(work, "extract");
  mkdirSync(extractDir, { recursive: true });
  execFileSync(bash, ["-c", `tar xzf '${archive}' -C '${extractDir}'`]);
  const stateTar = execFileSync(bash, ["-c", `ls '${extractDir}'/shards-*/u1-state.tar.gz`], { encoding: "utf8" }).trim();
  const inner = execFileSync(bash, ["-c", `tar tzf '${stateTar}'`], { encoding: "utf8" });
  for (const part of ["workspace/notes.md", "skills/demo/SKILL.md", "mcp/servers.json", "channels/channels.json"]) {
    check(`the shard archive contains ${part}`, inner.includes(part), true);
  }

  const dbCopy = execFileSync(
    node,
    ["-e", 'const {DatabaseSync}=require("node:sqlite");const d=new DatabaseSync(process.argv[1],{readOnly:true});console.log(d.prepare("select x from t").get().x);d.close();', join(extractDir, "shards-" + outer.find((l) => l.includes("shards-"))?.split("/")[0]?.replace("shards-", "") ?? "", "u1.sqlite")],
    { encoding: "utf8" },
  ).trim();
  check("the archived database still reads", dbCopy, "kept");

  // The archive is only half the promise: restore it into a fresh directory and
  // assert the identity row, the shard database, the workspace and the root
  // tokens all come back.
  const stamp = (archive.split("shards-")[1] || "").replace(/\.tar\.gz$/, "");
  const restored = join(work, "restored");
  const restoreRun = spawnSync(bash, [join(root, "deploy", "restore.sh"), stamp], {
    env: { ...process.env, BACKUP_DIR: backups, TARGET: restored, NODE_BIN: node, RESTORE_FORCE: "1" },
    encoding: "utf8",
  });
  check("the restore script exits cleanly", restoreRun.status, 0);
  if (restoreRun.status !== 0) console.log(restoreRun.stdout, restoreRun.stderr);

  check("the restored identity database is there", existsSync(join(restored, "auth.sqlite")), true);
  const restoredUser = execFileSync(node, [
    "-e",
    'const {DatabaseSync}=require("node:sqlite");const d=new DatabaseSync(process.argv[1],{readOnly:true});console.log(d.prepare("select username from users").get().username);d.close();',
    join(restored, "auth.sqlite"),
  ], { encoding: "utf8" }).trim();
  check("the identity row survives the restore", restoredUser, "tester");

  const restoredRow = execFileSync(node, [
    "-e",
    'const {DatabaseSync}=require("node:sqlite");const d=new DatabaseSync(process.argv[1],{readOnly:true});console.log(d.prepare("select x from t").get().x);d.close();',
    join(restored, "users", "u1", "nova.sqlite"),
  ], { encoding: "utf8" }).trim();
  check("the shard database survives the restore", restoredRow, "kept");
  check("the workspace survives the restore", readFileSync(join(restored, "users", "u1", "workspace", "notes.md"), "utf8"), "hello");
  check("the skills survive the restore", existsSync(join(restored, "users", "u1", "skills", "demo", "SKILL.md")), true);
  check("the MCP manifest survives the restore", existsSync(join(restored, "users", "u1", "mcp", "servers.json")), true);
  check("the root channel tokens survive the restore", readFileSync(join(restored, "channels", "channels.json"), "utf8").includes("SECRET"), true);
  check("the root policy survives the restore", existsSync(join(restored, "policy.json")), true);

  const overwrite = spawnSync(bash, [join(root, "deploy", "restore.sh"), stamp], {
    env: { ...process.env, BACKUP_DIR: backups, TARGET: restored, NODE_BIN: node },
    encoding: "utf8",
  });
  check("a restore refuses a non-empty target without force", overwrite.status === 0, false);
} catch (error) {
  console.error("FATAL", error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  rmSync(work, { recursive: true, force: true });
  const failed = results.filter((entry) => !entry.ok).length;
  if (failed > 0) process.exitCode = 1;
  console.log(`\n${results.length - failed}/${results.length} checks passed`);
}
