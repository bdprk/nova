import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  archiveOutbox,
  collectOutbox,
  describeAttachments,
  guessMimeType,
  MAX_ATTACHMENT_BYTES,
  safeFileName,
  saveInboundAttachments,
} from "./attachments.ts";

const bytes = (text: string) => new TextEncoder().encode(text);

test("safeFileName strips directories and control characters", () => {
  assert.equal(safeFileName("../../etc/passwd"), "passwd");
  assert.equal(safeFileName("C:\\Windows\\win.ini"), "win.ini");
  assert.equal(safeFileName("a\u0000b.txt"), "ab.txt");
  assert.equal(safeFileName(".."), "file");
  assert.equal(safeFileName(""), "file");
  assert.equal(safeFileName("report.pdf"), "report.pdf");
});

test("safeFileName keeps the extension when shortening", () => {
  const long = `${"x".repeat(300)}.md`;
  const result = safeFileName(long);
  assert.equal(result.length, 120);
  assert.ok(result.endsWith(".md"));
});

test("guessMimeType prefers the platform type and falls back to the extension", () => {
  assert.equal(guessMimeType("a.bin", "image/png"), "image/png");
  assert.equal(guessMimeType("notes.MD"), "text/markdown");
  assert.equal(guessMimeType("archive.unknown"), "application/octet-stream");
});

test("inbound files land under inbox/<channel>/<message> with unique names", async () => {
  const root = await mkdtemp(join(tmpdir(), "nova-attach-"));
  const saved = await saveInboundAttachments(join(root, "inbox"), "telegram", "42", [
    { name: "photo.jpg", data: bytes("one") },
    { name: "photo.jpg", data: bytes("two") },
  ]);

  assert.equal(saved.length, 2);
  assert.equal(saved[0].relativePath, "inbox/telegram/42/photo.jpg");
  assert.equal(saved[1].relativePath, "inbox/telegram/42/photo-2.jpg");
  assert.equal(await readFile(join(root, saved[0].relativePath), "utf8"), "one");
  assert.equal(await readFile(join(root, saved[1].relativePath), "utf8"), "two");
});

test("a crafted message id cannot escape the inbox", async () => {
  const root = await mkdtemp(join(tmpdir(), "nova-attach-"));
  const saved = await saveInboundAttachments(join(root, "inbox"), "telegram", "../../evil", [
    { name: "a.txt", data: bytes("x") },
  ]);
  assert.equal(saved[0].relativePath, "inbox/telegram/evil/a.txt");
});

test("empty and oversized files are skipped", async () => {
  const root = await mkdtemp(join(tmpdir(), "nova-attach-"));
  const saved = await saveInboundAttachments(join(root, "inbox"), "discord", "1", [
    { name: "empty.txt", data: new Uint8Array() },
    { name: "huge.bin", data: new Uint8Array(MAX_ATTACHMENT_BYTES + 1) },
    { name: "ok.txt", data: bytes("ok") },
  ]);
  assert.deepEqual(saved.map((item) => item.name), ["ok.txt"]);
});

test("describeAttachments lists every file for the model", () => {
  assert.equal(describeAttachments([]), "");
  const note = describeAttachments([
    { relativePath: "inbox/telegram/1/a.pdf", name: "a.pdf", mimeType: "application/pdf", size: 3 },
  ]);
  assert.match(note, /inbox\/telegram\/1\/a\.pdf/);
  assert.match(note, /application\/pdf/);
});

test("outbox files are collected then archived, so they are sent once", async () => {
  const root = await mkdtemp(join(tmpdir(), "nova-attach-"));
  const outbox = join(root, "outbox");
  await mkdir(outbox, { recursive: true });
  await writeFile(join(outbox, "report.md"), "hello");
  await writeFile(join(outbox, "skip-empty.txt"), "");

  const files = await collectOutbox(outbox);
  assert.deepEqual(files.map((file) => file.name), ["report.md"]);

  await archiveOutbox(outbox, files);
  assert.deepEqual(await collectOutbox(outbox), []);
  const sent = await collectOutbox(join(outbox, "sent"));
  assert.equal(sent.length, 1);
  assert.equal(await readFile(sent[0].fullPath, "utf8"), "hello");
});
