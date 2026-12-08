import { mkdir, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { get as httpGet } from "node:http";
import { get as httpsGet } from "node:https";
import { HttpsProxyAgent } from "https-proxy-agent";

/** One inbound file, already fetched by the adapter. */
export type InboundAttachment = {
  name: string;
  mimeType?: string;
  data: Uint8Array;
};

/** One outbound file the adapter should deliver. */
export type OutboundAttachment = {
  name: string;
  mimeType: string;
  data: Uint8Array;
};

export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
export const MAX_ATTACHMENTS_PER_MESSAGE = 5;

/**
 * Downloads a platform file with a hard size cap. Written on `node:https`
 * rather than `fetch` so the adapter's proxy agent applies: Telegram media
 * hosts are frequently unreachable without it.
 */
export function downloadFile(url: string, proxyUrl?: string): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const isHttps = url.startsWith("https:");
    const agent = proxyUrl ? new HttpsProxyAgent(proxyUrl) : undefined;
    const options = agent ? ({ agent } as never) : {};
    const onResponse = (response: import("node:http").IncomingMessage) => {
        const status = response.statusCode ?? 0;
        if (status < 200 || status >= 300) {
          response.resume();
          reject(new Error(`Download failed with status ${status}`));
          return;
        }
        const declared = Number(response.headers["content-length"] ?? "0");
        if (declared > MAX_ATTACHMENT_BYTES) {
          response.resume();
          reject(new Error("File is larger than the 20 MB limit"));
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        response.on("data", (chunk: Buffer) => {
          total += chunk.byteLength;
          if (total > MAX_ATTACHMENT_BYTES) {
            response.destroy(new Error("File is larger than the 20 MB limit"));
            return;
          }
          chunks.push(chunk);
        });
        response.on("end", () => resolve(new Uint8Array(Buffer.concat(chunks))));
        response.on("error", reject);
    };
    const request = (isHttps ? httpsGet : httpGet)(url, options, onResponse);
    request.on("error", reject);
    request.setTimeout(30_000, () => request.destroy(new Error("Download timed out")));
  });
}

const EXTENSION_TYPES: Record<string, string> = {
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".json": "application/json",
  ".csv": "text/csv",
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".zip": "application/zip",
  ".mp3": "audio/mpeg",
  ".mp4": "video/mp4",
};

export function guessMimeType(name: string, fallback?: string): string {
  if (fallback && fallback.trim().length > 0) return fallback.trim();
  const lower = name.toLowerCase();
  for (const [extension, type] of Object.entries(EXTENSION_TYPES)) {
    if (lower.endsWith(extension)) return type;
  }
  return "application/octet-stream";
}

/**
 * Keeps the extension, drops directories and control characters, and bounds
 * the length. A sender controls this string, so it never reaches the
 * filesystem unchanged.
 */
export function safeFileName(input: string, fallback = "file"): string {
  const base = basename(input.replace(/\\/g, "/"))
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/[<>:"|?*]/g, "_")
    .replace(/^\.+/, "")
    .trim();
  const cleaned = base.length > 0 ? base : fallback;
  if (cleaned.length <= 120) return cleaned;
  const dot = cleaned.lastIndexOf(".");
  if (dot <= 0) return cleaned.slice(0, 120);
  const extension = cleaned.slice(dot).slice(0, 16);
  return `${cleaned.slice(0, 120 - extension.length)}${extension}`;
}

export type SavedAttachment = {
  /** Path relative to the workspace root, for the model to read. */
  relativePath: string;
  name: string;
  mimeType: string;
  size: number;
};

/**
 * Writes inbound files under `<inbox>/<channel>/<messageId>/`. Every component
 * is either an id from the platform or a sanitized name, so a crafted file name
 * cannot escape the directory.
 */
export async function saveInboundAttachments(
  inboxDir: string,
  channelId: string,
  messageId: string,
  attachments: InboundAttachment[],
): Promise<SavedAttachment[]> {
  if (attachments.length === 0) return [];
  const folderName = safeFileName(messageId, "message").slice(0, 60);
  const targetDir = join(inboxDir, channelId, folderName);
  await mkdir(targetDir, { recursive: true });
  const saved: SavedAttachment[] = [];
  const used = new Set<string>();
  for (const attachment of attachments.slice(0, MAX_ATTACHMENTS_PER_MESSAGE)) {
    if (attachment.data.byteLength === 0) continue;
    if (attachment.data.byteLength > MAX_ATTACHMENT_BYTES) continue;
    let name = safeFileName(attachment.name);
    let counter = 2;
    while (used.has(name.toLowerCase())) {
      const dot = name.lastIndexOf(".");
      name = dot > 0 ? `${name.slice(0, dot)}-${counter}${name.slice(dot)}` : `${name}-${counter}`;
      counter += 1;
    }
    used.add(name.toLowerCase());
    await writeFile(join(targetDir, name), attachment.data);
    saved.push({
      relativePath: ["inbox", channelId, folderName, name].join("/"),
      name,
      mimeType: guessMimeType(name, attachment.mimeType),
      size: attachment.data.byteLength,
    });
  }
  return saved;
}

/** The note appended to the user's text so the model knows files exist. */
export function describeAttachments(saved: SavedAttachment[]): string {
  if (saved.length === 0) return "";
  const lines = saved.map((item) => `- ${item.relativePath} (${item.mimeType}, ${item.size} bytes)`);
  return ["", "[Files attached to this message, saved in the workspace]", ...lines].join("\n");
}

export type OutboxFile = {
  fullPath: string;
  name: string;
  mimeType: string;
  data: Uint8Array;
};

/**
 * Files a turn wrote into `outbox/` are delivered to the chat and then moved to
 * `outbox/sent/`, so the same file is never sent twice.
 */
export async function collectOutbox(outboxDir: string): Promise<OutboxFile[]> {
  let entries;
  try {
    entries = await readdir(outboxDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const files: OutboxFile[] = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const fullPath = join(outboxDir, entry.name);
    try {
      const info = await stat(fullPath);
      if (info.size === 0 || info.size > MAX_ATTACHMENT_BYTES) continue;
      files.push({
        fullPath,
        name: entry.name,
        mimeType: guessMimeType(entry.name),
        data: await readFile(fullPath),
      });
    } catch {
      // A file can disappear between readdir and read; skip it.
    }
  }
  return files.slice(0, MAX_ATTACHMENTS_PER_MESSAGE);
}

export async function archiveOutbox(outboxDir: string, files: OutboxFile[]): Promise<void> {
  if (files.length === 0) return;
  const sentDir = join(outboxDir, "sent");
  await mkdir(sentDir, { recursive: true });
  for (const file of files) {
    const target = join(sentDir, `${Date.now()}-${file.name}`);
    await rename(file.fullPath, target).catch(() => undefined);
  }
}

