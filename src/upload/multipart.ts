import { HttpError } from "../http.ts";

/**
 * A deliberately tiny multipart/form-data parser.
 *
 * The only part this product needs is one file field, so the parser keeps the
 * first file and one optional text field and throws anything else away rather
 * than growing into a general-purpose streaming framework.
 */

export type UploadedPart = {
  field: string;
  filename?: string;
  content: Buffer;
};

const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;

export class UploadTooLargeError extends HttpError {}

/** Pulls the boundary out of `multipart/form-data; boundary=...`. */
export function boundaryOf(contentType: string | undefined): string {
  const raw = contentType?.split(";")[0]?.trim().toLowerCase();
  if (raw !== "multipart/form-data") throw new HttpError(400, "Expected multipart/form-data.");
  for (const part of (contentType ?? "").split(";").slice(1)) {
    const [key, ...rest] = part.trim().split("=");
    if (key.trim().toLowerCase() !== "boundary") continue;
    const value = rest.join("=").trim();
    if (value.length === 0) throw new HttpError(400, "multipart boundary is missing.");
    return value.replace(/^"|"$/g, "");
  }
  throw new HttpError(400, "multipart boundary is missing.");
}

/** Reads the whole request, bounded, so a huge file is refused not buffered. */
export async function readMultipart(
  req: import("node:http").IncomingMessage,
  boundary: string,
): Promise<UploadedPart[]> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > MAX_UPLOAD_BYTES) throw new UploadTooLargeError(413, "File is larger than the 20 MB upload limit.");
    chunks.push(buffer);
  }
  return parseParts(Buffer.concat(chunks), boundary);
}

function parseParts(body: Buffer, boundary: string): UploadedPart[] {
  const delimiter = Buffer.from(`--${boundary}`);
  const parts: UploadedPart[] = [];
  let start = findDelimiter(body, delimiter, 0);
  if (start < 0) return parts;
  start += delimiter.length;
  while (start <= body.length) {
    const next = findDelimiter(body, delimiter, start);
    const segment = next < 0 ? body.subarray(start) : body.subarray(start, next);
    const part = parsePart(segment);
    // The browser sends `path` before `file`; both matter, and a second file
    // part is ignored because this surface accepts one drop at a time.
    if (part && (part.field === "path" || (part.field === "file" && !parts.some((one) => one.field === "file")))) {
      parts.push(part);
    }
    if (next < 0) break;
    start = next + delimiter.length;
    // A closing delimiter ends the body; anything after it is the epilogue.
    if (body.subarray(start, start + 2).toString("latin1") === "--") break;
  }
  return parts;
}

function findDelimiter(body: Buffer, delimiter: Buffer, from: number): number {
  const at = body.indexOf(delimiter, from);
  // A boundary must sit on its own line; a "--" inside a binary file is not one.
  if (at < 0) return -1;
  // The first delimiter starts the body, so there is no preceding newline to
  // check. Every later one must follow CRLF.
  if (at === 0) return at;
  const before = body[at - 1];
  if (before === 0x0d || before === 0x0a) return at;
  return findDelimiter(body, delimiter, at + 1);
}

function parsePart(segment: Buffer): UploadedPart | undefined {
  const blank = segment.indexOf(Buffer.from("\r\n\r\n"));
  if (blank < 0) return undefined;
  const header = segment.subarray(0, blank).toString("utf8");
  // Every part ends with CRLF before the next boundary; that newline belongs to
  // the framing, not to the file.
  const raw = segment.subarray(blank + 4);
  const content = raw.length >= 2 && raw[raw.length - 2] === 0x0d && raw[raw.length - 1] === 0x0a
    ? raw.subarray(0, raw.length - 2)
    : raw;
  const line = header
    .split("\r\n")
    .find((candidate) => /^content-disposition:/i.test(candidate));
  if (!line) return undefined;
  const field = quoted(line, "name") ?? "";
  const filename = quoted(line, "filename");
  return { field, filename, content };
}

function quoted(value: string, key: string): string | undefined {
  // Anchor to a parameter boundary: an unanchored `name="..."` also matches
  // inside `filename="..."`, which would let a file part rename itself.
  const match = value.match(new RegExp(`(?:^|;)\\s*${key}\\s*=\\s*"([^"]*)"`, "i"));
  return match?.[1];
}
