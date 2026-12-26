import { createHash } from "node:crypto";
import { mkdir, open, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { resolveSafe, WorkspaceNotFoundError, WorkspacePathError } from "../workspace/paths.ts";

/**
 * Canvases: small, self-contained pages the agent builds for its owner.
 *
 * A canvas is a plain HTML file under `canvases/` in the account's workspace.
 * The workspace is the only source of truth — there is no second metadata
 * document to drift from it, no separate id space, and deleting the file is
 * the same operation the workspace drawer already offers.
 *
 * They are shown in a sandboxed iframe with an opaque origin. The document
 * carries a restrictive CSP and the preview route sends the same policy as a
 * header, so a canvas cannot read the app's cookies, call nova's API, or load
 * a remote script even if its author writes one. A canvas is a drawing, not a
 * privileged page.
 */

export const CANVAS_DIR = "canvases";
export const MAX_CANVAS_BYTES = 512 * 1024;
const MAX_PREVIEW_BYTES = 2 * 1024 * 1024;
const MAX_TITLE = 120;
const MAX_SLUG = 48;

/**
 * The offline policy embedded in every canvas.
 *
 * `sandbox` cannot live in a meta tag (the browser ignores it there), so the
 * document policy covers the dangerous capabilities that do work from meta:
 * no network, no forms, no base URI, no frames. The preview route adds the
 * `sandbox allow-scripts` directive as a header, which is what gives the page
 * an opaque origin when it is framed or opened in a tab.
 */
export const CANVAS_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; font-src data:; media-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-src 'none'";

/** The full response policy: the document policy plus a unique origin. */
export const CANVAS_RESPONSE_CSP = `sandbox allow-scripts; ${CANVAS_CSP}`;

export class CanvasError extends Error {}

export class CanvasNotFoundError extends CanvasError {}

export type CanvasMeta = {
  /** File stem, stable for the life of the canvas. */
  id: string;
  /** Workspace-relative path, e.g. `canvases/sales.html`. */
  path: string;
  title: string;
  bytes: number;
  updatedAt: number;
};

export type CanvasInput = {
  title: string;
  html: string;
  description?: string;
};

function cleanTitle(input: string): string {
  return input.replace(/\s+/g, " ").trim().slice(0, MAX_TITLE);
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function decodeEntities(text: string): string {
  // Out-of-range or surrogate entities stay literal instead of throwing:
  // a malformed <title> must not break the canvas list or the preview.
  const numeric = (value: string, radix: number): string | undefined => {
    const point = Number.parseInt(value, radix);
    if (!Number.isInteger(point) || point < 0 || point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff)) return undefined;
    return String.fromCodePoint(point);
  };
  return text
    .replace(/&#x([0-9a-f]+);/gi, (match, hex: string) => numeric(hex, 16) ?? match)
    .replace(/&#(\d+);/g, (match, dec: string) => numeric(dec, 10) ?? match)
    .replace(/&(amp|lt|gt|quot|apos|#39);/gi, (_, name: string) => {
      const lower = name.toLowerCase();
      if (lower === "amp") return "&";
      if (lower === "lt") return "<";
      if (lower === "gt") return ">";
      if (lower === "quot") return '"';
      return "'";
    });
}

/**
 * A readable id from a title, or a short hash when the title has no ASCII
 * letters or digits (a fully CJK title should still produce a stable file
 * name rather than an empty string).
 */
export function slugForTitle(title: string): string {
  const base = title
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, MAX_SLUG)
    .replace(/-+$/g, "");
  if (base.length > 0) return base;
  return `canvas-${createHash("sha1").update(title).digest("hex").slice(0, 8)}`;
}

function hasCsp(document: string): boolean {
  return /<meta[^>]+http-equiv\s*=\s*["']?content-security-policy/i.test(document);
}

function injectIntoHead(document: string, snippet: string): string {
  const head = /<head\b[^>]*>/i.exec(document);
  if (head) {
    const at = head.index + head[0].length;
    return document.slice(0, at) + snippet + document.slice(at);
  }
  const body = /<body\b/i.exec(document);
  if (body) {
    return `${document.slice(0, body.index)}<head>${snippet}</head>${document.slice(body.index)}`;
  }
  const html = /<html\b[^>]*>/i.exec(document);
  if (html) {
    const at = html.index + html[0].length;
    return `${document.slice(0, at)}<head>${snippet}</head>${document.slice(at)}`;
  }
  return `${snippet}${document}`;
}

/**
 * Turn model-authored HTML into the stored document.
 *
 * A fragment gets a full document around it. A complete document keeps its
 * markup but gains the CSP (and a title, when it has none). Injecting the
 * policy here matters because a canvas can also be opened as a plain file;
 * the preview route's header is not present in that case.
 */
export function canvasDocument(title: string, html: string): string {
  const clean = html.trim();
  if (clean.length === 0) throw new CanvasError("The canvas HTML is empty.");
  const full = /<(?:!doctype\s+html|html|head|body)\b/i.test(clean);
  let document: string;

  if (!full) {
    document = [
      "<!doctype html>",
      '<html lang="en">',
      "<head>",
      '<meta charset="utf-8">',
      '<meta name="viewport" content="width=device-width, initial-scale=1">',
      `<title>${escapeHtml(title)}</title>`,
      `<meta http-equiv="Content-Security-Policy" content="${CANVAS_CSP}">`,
      "</head>",
      "<body>",
      clean,
      "</body>",
      "</html>",
    ].join("\n");
  } else {
    document = clean;
    if (!hasCsp(document)) {
      document = injectIntoHead(document, `<meta http-equiv="Content-Security-Policy" content="${CANVAS_CSP}">`);
    }
    if (!/<title\b[^>]*>[\s\S]*?<\/title>/i.test(document)) {
      document = injectIntoHead(document, `<title>${escapeHtml(title)}</title>`);
    }
  }

  if (Buffer.byteLength(document, "utf8") > MAX_CANVAS_BYTES) {
    throw new CanvasError(`The canvas is larger than ${Math.round(MAX_CANVAS_BYTES / 1024)} KB.`);
  }
  return document;
}

function titleOf(document: string, fallback: string): string {
  const match = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(document);
  if (!match) return fallback;
  const text = decodeEntities(match[1].replace(/\s+/g, " ").trim());
  return text.length > 0 ? text.slice(0, MAX_TITLE) : fallback;
}

function fallbackTitle(id: string): string {
  return id.replace(/[-_]+/g, " ").trim() || id;
}

/** Guard the id before it becomes a path: one flat file, no traversal. */
function checkId(raw: string): string {
  const id = raw.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(id) || id === "." || id === "..") {
    throw new CanvasError("That is not a valid canvas id.");
  }
  return id;
}

export function canvasRelativePath(id: string): string {
  return `${CANVAS_DIR}/${checkId(id)}.html`;
}

/**
 * Create a new canvas without ever replacing an existing one.
 *
 * A title that already exists gets `-2`, `-3`, … so a second draft is a new
 * canvas rather than a silent overwrite. Editing in place remains a normal
 * workspace write, which means it goes through the same approval gate as any
 * other existing file.
 */
export async function createCanvas(
  workspaceDir: string,
  input: CanvasInput,
  now = Date.now(),
): Promise<CanvasMeta & { created: boolean }> {
  const title = cleanTitle(input.title);
  if (title.length === 0) throw new CanvasError("A canvas title is required.");
  const document = canvasDocument(title, input.html);
  const bytes = Buffer.byteLength(document, "utf8");
  const dir = join(workspaceDir, CANVAS_DIR);
  await mkdir(dir, { recursive: true });

  const base = slugForTitle(title);
  for (let index = 1; index <= 50; index += 1) {
    const id = index === 1 ? base : `${base}-${index}`;
    const target = join(dir, `${id}.html`);
    try {
      await writeFile(target, document, { encoding: "utf8", flag: "wx" });
      return { id, path: `${CANVAS_DIR}/${id}.html`, title, bytes, updatedAt: now, created: true };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw error;
    }
  }
  throw new CanvasError("Too many canvases share that title.");
}

/** Every canvas in the account, newest first. A missing folder is an empty list. */
export async function listCanvases(workspaceDir: string, limit = 200): Promise<CanvasMeta[]> {
  const dir = join(workspaceDir, CANVAS_DIR);
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const rows: CanvasMeta[] = [];
  for (const name of names) {
    if (!/\.html$/i.test(name) || name.startsWith(".")) continue;
    const id = name.slice(0, -5);
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(id)) continue;
    const target = join(dir, name);
    const info = await stat(target).catch(() => undefined);
    if (!info?.isFile()) continue;
    let head = "";
    try {
      // Only the head is needed for the title; reading a 2 MB page in full for
      // every row would make a large canvas folder an expensive list.
      const handle = await open(target, "r");
      try {
        const buffer = Buffer.alloc(16 * 1024);
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
        head = buffer.subarray(0, bytesRead).toString("utf8");
      } finally {
        await handle.close();
      }
    } catch {
      // A file that vanished between readdir and read is simply not listed.
      continue;
    }
    rows.push({
      id,
      path: `${CANVAS_DIR}/${name}`,
      title: titleOf(head, fallbackTitle(id)),
      bytes: info.size,
      updatedAt: Math.round(info.mtimeMs),
    });
  }
  rows.sort((a, b) => b.updatedAt - a.updatedAt || a.title.localeCompare(b.title));
  return rows.slice(0, Math.max(1, limit));
}

/** One canvas, for the preview route. */
export async function readCanvas(
  workspaceDir: string,
  rawId: string,
): Promise<{ meta: CanvasMeta; html: string }> {
  const id = checkId(rawId);
  let target: string;
  try {
    target = await resolveSafe(workspaceDir, canvasRelativePath(id), true);
  } catch (error) {
    if (error instanceof WorkspaceNotFoundError) throw new CanvasNotFoundError("Unknown canvas.");
    throw error instanceof WorkspacePathError ? new CanvasError(error.message) : error;
  }
  const info = await stat(target).catch(() => undefined);
  if (!info?.isFile()) throw new CanvasNotFoundError("Unknown canvas.");
  if (info.size > MAX_PREVIEW_BYTES) {
    throw new CanvasError("That canvas is too large to preview.");
  }
  const html = await readFile(target, "utf8");
  return {
    meta: {
      id,
      path: `${CANVAS_DIR}/${id}.html`,
      title: titleOf(html, fallbackTitle(id)),
      bytes: info.size,
      updatedAt: Math.round(info.mtimeMs),
    },
    html,
  };
}