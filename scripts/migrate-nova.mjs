#!/usr/bin/env node
// One-time migration for databases created before the nova rename.
//
// The document kinds moved from "aedot.*" to "nova.*". pi-durable addresses a
// document by kind, so an old database would open with empty chats, memory,
// routines, approvals and goals until the rows are rewritten.
//
// Usage:
//   node scripts/migrate-nova.mjs [dataDir]
//   node scripts/migrate-nova.mjs --dry-run [dataDir]
//
// dataDir defaults to ./data. The script handles both the legacy single-file
// layout (aedot.sqlite) and an already-renamed nova.sqlite.
import { existsSync, renameSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const dataDir = resolve(args.find((arg) => !arg.startsWith("--")) ?? "data");

const RENAMES = [
  ["aedot.memory", "nova.memory"],
  ["aedot.chats", "nova.chats"],
  ["aedot.reminders", "nova.reminders"],
  ["aedot.notifications", "nova.notifications"],
  ["aedot.routines", "nova.routines"],
  ["aedot.approvals", "nova.approvals"],
  ["aedot.channel-links", "nova.channel-links"],
  ["aedot.goals", "nova.goals"],
];

function databasePath() {
  const legacy = join(dataDir, "aedot.sqlite");
  const current = join(dataDir, "nova.sqlite");
  if (existsSync(current)) return current;
  if (existsSync(legacy)) {
    if (dryRun) {
      console.log(`[dry-run] would rename ${legacy} -> ${current}`);
      return legacy;
    }
    // A live SQLite database keeps recent commits in the -wal sidecar. Renaming
    // only the main file would leave that data behind, so fold the WAL back
    // into the main file first; switching the journal mode does the checkpoint
    // and removes the sidecars.
    const legacyDb = new DatabaseSync(legacy);
    try {
      legacyDb.exec("pragma journal_mode = delete");
    } finally {
      legacyDb.close();
    }
    for (const suffix of ["-wal", "-shm"]) {
      if (existsSync(legacy + suffix)) rmSync(legacy + suffix, { force: true });
    }
    renameSync(legacy, current);
    console.log(`renamed ${legacy} -> ${current}`);
    return current;
  }
  return undefined;
}

function rewriteKind(value) {
  for (const [from, to] of RENAMES) {
    if (value === from) return to;
  }
  return undefined;
}

const path = databasePath();
if (!path) {
  console.log(`no database under ${dataDir}; nothing to migrate`);
  process.exit(0);
}

const db = new DatabaseSync(path);
const tables = new Set(
  db.prepare("select name from sqlite_master where type = 'table'").all().map((row) => row.name),
);
if (!tables.has("documents")) {
  console.log(`${path} has no documents table; nothing to migrate`);
  process.exit(0);
}

let documentUpdates = 0;
let revisionUpdates = 0;
let recordUpdates = 0;

db.exec("begin");
try {
  for (const [from, to] of RENAMES) {
    const rows = db.prepare("select id from documents where kind = ?").all(from);
    if (rows.length > 0) {
      if (!dryRun) db.prepare("update documents set kind = ? where kind = ?").run(to, from);
      documentUpdates += rows.length;
      console.log(`${dryRun ? "[dry-run] " : ""}documents ${from} -> ${to}: ${rows.length}`);
    }
  }

  // Revision content carries its own copy of the kind.
  const revisions = db.prepare("select document_id, seq, content from document_revisions").all();
  const updateRevision = db.prepare(
    "update document_revisions set content = ? where document_id = ? and seq = ?",
  );
  for (const row of revisions) {
    let parsed;
    try {
      parsed = JSON.parse(row.content);
    } catch {
      continue;
    }
    const next = rewriteKind(parsed?.kind);
    if (!next) continue;
    parsed.kind = next;
    if (!dryRun) updateRevision.run(JSON.stringify(parsed), row.document_id, row.seq);
    revisionUpdates += 1;
  }
  if (revisionUpdates > 0) {
    console.log(`${dryRun ? "[dry-run] " : ""}document_revisions rewritten: ${revisionUpdates}`);
  }

  // The record column keeps a second copy of the kind. Reads address a document
  // by the kind column, but a fork compares `record.kind`, so both must agree.
  const records = db.prepare("select id, record from documents").all();
  const updateRecord = db.prepare("update documents set record = ? where id = ?");
  for (const row of records) {
    let parsed;
    try {
      parsed = JSON.parse(row.record);
    } catch {
      continue;
    }
    const next = rewriteKind(parsed?.kind);
    if (!next) continue;
    parsed.kind = next;
    if (!dryRun) updateRecord.run(JSON.stringify(parsed), row.id);
    recordUpdates += 1;
  }
  if (recordUpdates > 0) {
    console.log(`${dryRun ? "[dry-run] " : ""}document records rewritten: ${recordUpdates}`);
  }

  if (!dryRun) db.exec("commit");
  else db.exec("rollback");
} catch (error) {
  db.exec("rollback");
  throw error;
} finally {
  db.close();
}

if (documentUpdates === 0 && revisionUpdates === 0 && recordUpdates === 0) {
  console.log("already migrated; no rows changed");
} else if (!dryRun) {
  console.log("migration complete");
}
