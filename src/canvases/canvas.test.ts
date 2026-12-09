import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  CANVAS_CSP,
  CanvasError,
  CanvasNotFoundError,
  canvasDocument,
  createCanvas,
  listCanvases,
  readCanvas,
  slugForTitle,
} from "./canvas.ts";

async function workspace(): Promise<{ dir: string; done: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), "nova-canvas-"));
  return { dir, done: () => rm(dir, { recursive: true, force: true }) };
}

test("a fragment becomes a complete offline document", () => {
  const document = canvasDocument("Sales", "<p>Hello</p>");
  assert.match(document, /^<!doctype html>/i);
  assert.match(document, /<title>Sales<\/title>/);
  assert.match(document, /<p>Hello<\/p>/);
  assert.ok(document.includes(CANVAS_CSP));
  assert.match(document, /default-src 'none'/);
});

test("a full document keeps its markup and gains the policy and title once", () => {
  const source = '<!doctype html><html><head><meta charset="utf-8"></head><body><h1>Hi</h1></body></html>';
  const once = canvasDocument("Board", source);
  const twice = canvasDocument("Board", once);
  assert.match(once, /<h1>Hi<\/h1>/);
  assert.equal(once.match(/Content-Security-Policy/g)?.length, 1);
  assert.equal(twice.match(/Content-Security-Policy/g)?.length, 1);
  assert.equal(twice.match(/<title>/g)?.length, 1);
});

test("a title is escaped inside a generated document", () => {
  const document = canvasDocument("<b>Danger</b>", "<p>x</p>");
  assert.match(document, /<title>&lt;b&gt;Danger&lt;\/b&gt;<\/title>/);
  assert.doesNotMatch(document, /<title><b>/);
});

test("a slug is readable when possible and stable when the title is CJK", () => {
  assert.equal(slugForTitle("Sales 2026"), "sales-2026");
  assert.equal(slugForTitle("  Quarterly / Review  "), "quarterly-review");
  const cjk = slugForTitle("销售看板");
  assert.match(cjk, /^canvas-[0-9a-f]{8}$/);
  assert.equal(cjk, slugForTitle("销售看板"));
});

test("creating never overwrites: a second canvas gets a suffix", async () => {
  const ws = await workspace();
  try {
    const first = await createCanvas(ws.dir, { title: "Sales", html: "<p>one</p>" });
    const second = await createCanvas(ws.dir, { title: "Sales", html: "<p>two</p>" });
    assert.equal(first.path, "canvases/sales.html");
    assert.equal(second.path, "canvases/sales-2.html");
    const read = await readCanvas(ws.dir, "sales");
    assert.match(read.html, /one/);
  } finally {
    await ws.done();
  }
});

test("the listing reads titles, skips non-canvases, and is newest first", async () => {
  const ws = await workspace();
  try {
    await createCanvas(ws.dir, { title: "Sales & Ops", html: "<p>a</p>" }, 1_000);
    await createCanvas(ws.dir, { title: "Later", html: "<p>b</p>" }, 2_000);
    await writeFile(join(ws.dir, "canvases", "notes.txt"), "not a canvas");
    await writeFile(join(ws.dir, "canvases", ".hidden.html"), "<title>hidden</title>");
    const items = await listCanvases(ws.dir);
    assert.deepEqual(
      items.map((item) => item.title),
      ["Later", "Sales & Ops"],
    );
  } finally {
    await ws.done();
  }
});

test("reading a canvas rejects traversal and unknown ids", async () => {
  const ws = await workspace();
  try {
    await assert.rejects(() => readCanvas(ws.dir, "../nova"), CanvasError);
    await assert.rejects(() => readCanvas(ws.dir, ".."), CanvasError);
    await assert.rejects(() => readCanvas(ws.dir, "missing"), CanvasNotFoundError);
  } finally {
    await ws.done();
  }
});

test("an oversized canvas is refused before it reaches the workspace", async () => {
  const ws = await workspace();
  try {
    await assert.rejects(
      () => createCanvas(ws.dir, { title: "Huge", html: "x".repeat(600 * 1024) }),
      CanvasError,
    );
  } finally {
    await ws.done();
  }
});

test("listing an account without a canvases folder returns an empty list", async () => {
  const ws = await workspace();
  try {
    assert.deepEqual(await listCanvases(ws.dir), []);
  } finally {
    await ws.done();
  }
});