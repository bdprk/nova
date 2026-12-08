/**
 * Migration regression test.
 *
 * The legacy database is normally left behind by a killed process, so its rows
 * live in the -wal sidecar rather than the main file. This builds exactly that
 * shape, runs both migration scripts against a temp tree, and asserts the rows
 * survive, are renamed, and that the desktop copy lands in the nova directory.
 */
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";

const root = process.cwd();
const failures = [];
let checks = 0;

function check(label, actual, expected) {
  checks += 1;
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures.push(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}  (${JSON.stringify(actual)} vs ${JSON.stringify(expected)})`);
}

function run(script, args, env) {
  return spawnSync(process.execPath, [join(root, "scripts", script), ...args], {
    cwd: root,
    env: { ...process.env, ...env },
    encoding: "utf8",
  });
}

const workspace = mkdtempSync(join(tmpdir(), "nova-migrate-test-"));
let openDb;
try {
  // 1. A legacy WAL database with rows that only exist in the sidecar.
  const dataDir = join(workspace, "data");
  mkdirSync(dataDir, { recursive: true });
  const legacy = join(dataDir, "aedot.sqlite");
  const writer = new DatabaseSync(legacy);
  writer.exec("pragma journal_mode = wal");
  writer.exec(
    "create table documents (id text primary key, kind text not null, record text not null)",
  );
  writer.exec("create table document_revisions (document_id text, seq integer, content text)");
  writer.exec(
    "insert into documents values ('m1', 'aedot.memory', '{\"id\":1,\"kind\":\"aedot.memory\",\"text\":\"keep me\"}')",
  );
  writer.exec(
    "insert into documents values ('c1', 'aedot.chats', '{\"id\":2,\"kind\":\"aedot.chats\"}')",
  );
  writer.exec("insert into document_revisions values ('m1', 1, '{\"kind\":\"aedot.memory\",\"text\":\"keep me\"}')");

  // Copy while the connection is open, so the rows are still in -wal.
  const snapshot = join(workspace, "snapshot");
  mkdirSync(snapshot, { recursive: true });
  for (const name of ["aedot.sqlite", "aedot.sqlite-wal", "aedot.sqlite-shm"]) {
    if (existsSync(join(dataDir, name))) cpSync(join(dataDir, name), join(snapshot, name));
  }
  writer.close();
  const wal = join(snapshot, "aedot.sqlite-wal");
  check("the fixture has a WAL sidecar", existsSync(wal) && statSync(wal).size > 0, true);

  const migrateDir = join(workspace, "migrate");
  mkdirSync(migrateDir, { recursive: true });
  for (const name of readdirSync(snapshot)) cpSync(join(snapshot, name), join(migrateDir, name));

  // The dry run gets its own copy: opening a WAL database can checkpoint it,
  // which would hide the very bug this test is about.
  const dryDir = join(workspace, "dry");
  mkdirSync(dryDir, { recursive: true });
  for (const name of readdirSync(snapshot)) cpSync(join(snapshot, name), join(dryDir, name));
  const dry = run("migrate-nova.mjs", ["--dry-run", dryDir]);
  check("dry run succeeds", dry.status, 0);
  check("dry run leaves the legacy file", existsSync(join(dryDir, "aedot.sqlite")), true);
  check("dry run never creates nova.sqlite", existsSync(join(dryDir, "nova.sqlite")), false);

  const real = run("migrate-nova.mjs", [migrateDir]);
  check("migration succeeds", real.status, 0);
  check("legacy file renamed", existsSync(join(migrateDir, "aedot.sqlite")), false);
  check("legacy WAL sidecars are gone", existsSync(join(migrateDir, "aedot.sqlite-wal")), false);
  check("nova file exists", existsSync(join(migrateDir, "nova.sqlite")), true);

  openDb = new DatabaseSync(join(migrateDir, "nova.sqlite"));
  const hasDocuments = openDb
    .prepare("select name from sqlite_master where type = 'table' and name = 'documents'")
    .get();
  const kinds = hasDocuments
    ? openDb.prepare("select kind from documents order by id").all().map((row) => row.kind)
    : [];
  const revisionRow = hasDocuments ? openDb.prepare("select content from document_revisions").get() : null;
  const recordRows = hasDocuments
    ? openDb.prepare("select record from documents order by id").all().map((row) => JSON.parse(row.record))
    : [];
  openDb.close();
  openDb = undefined;
  check("WAL rows survived the rename", kinds, ["nova.chats", "nova.memory"]);
  check("revision row survived", Boolean(revisionRow), true);
  check("revision content rewritten", revisionRow ? JSON.parse(revisionRow.content).kind : null, "nova.memory");
  check("document records rewritten", recordRows.map((row) => row.kind), ["nova.chats", "nova.memory"]);
  check("record payload preserved", recordRows[1]?.text, "keep me");

  // 2. The desktop copy puts a pre-rename install under nova/ and leaves it alone.
  const local = join(workspace, "local");
  mkdirSync(join(local, "aedot", "data", "workspace"), { recursive: true });
  writeFileSync(join(local, "aedot", "data", "workspace", "note.md"), "hello");
  for (const name of readdirSync(snapshot)) {
    cpSync(join(snapshot, name), join(local, "aedot", "data", name));
  }
  const desktop = run("migrate-desktop-data.mjs", [], { LOCALAPPDATA: local });
  check("desktop migration succeeds", desktop.status, 0);
  check("desktop workspace copied", existsSync(join(local, "nova", "data", "workspace", "note.md")), true);
  check("desktop database migrated", existsSync(join(local, "nova", "data", "nova.sqlite")), true);
  const desktopDb = new DatabaseSync(join(local, "nova", "data", "nova.sqlite"), { readOnly: true });
  const desktopKinds = desktopDb.prepare("select kind from documents order by id").all().map((row) => row.kind);
  desktopDb.close();
  check("desktop copy kept the rows", desktopKinds, ["nova.chats", "nova.memory"]);
  check("old install left in place", existsSync(join(local, "aedot", "data", "aedot.sqlite")), true);

  const second = run("migrate-desktop-data.mjs", [], { LOCALAPPDATA: local });
  check("second run refuses to overwrite", second.stdout.includes("already has data"), true);
} finally {
  try {
    openDb?.close();
  } catch {}
  // Windows keeps a handle briefly after close; retry before giving up.
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      rmSync(workspace, { recursive: true, force: true });
      break;
    } catch {
      if (attempt === 4) console.error(`could not remove ${workspace}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}

if (failures.length > 0) {
  console.error(`\n${failures.length} failure(s):`);
  for (const failure of failures) console.error(`  ${failure}`);
  process.exit(1);
}
console.log(`\n${checks}/${checks} checks passed`);
