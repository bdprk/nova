import { createReadStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { HttpError, readJson, sendJson, textField } from "../http.ts";
import { boundaryOf, readMultipart } from "../upload/multipart.ts";
import type { RouteHandler, RouteRequest, RouteDeps } from "./types.ts";

function attachmentDisposition(name: string): string {
  const fallback = name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_") || "download";
  const encoded = [...Buffer.from(name, "utf8")]
    .map((byte) => `%${byte.toString(16).padStart(2, "0").toUpperCase()}`)
    .join("");
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

/** The private workspace: browse, read, write, rename, delete, and content search. */
export const handleWorkspace: RouteHandler = async (request: RouteRequest, deps: RouteDeps) => {
  const { host } = deps;
  const { req, res, url, method, path } = request;

  if (path === "/api/workspace" && method === "GET") {
    const dir = url.searchParams.get("path") ?? "";
    sendJson(res, 200, await host.listWorkspace(dir));
    return true;
  }

  if (path === "/api/workspace/search" && method === "GET") {
    const query = url.searchParams.get("q") ?? "";
    const dir = url.searchParams.get("path") ?? "";
    if (query.trim().length === 0) throw new HttpError(400, "q is required");
    const raw = Number(url.searchParams.get("limit") ?? "50");
    const limit = Number.isFinite(raw) ? Math.min(Math.max(Math.trunc(raw), 1), 100) : 50;
    sendJson(res, 200, await host.searchWorkspaceFiles(query, dir, limit));
    return true;
  }

  if (path === "/api/workspace/download" && method === "GET") {
    const file = url.searchParams.get("path") ?? "";
    if (file.trim().length === 0) throw new HttpError(400, "path is required");
    const target = await host.locateWorkspaceFile(file);
    res.writeHead(200, {
      "content-type": "application/octet-stream",
      "content-length": target.size,
      "content-disposition": attachmentDisposition(target.name),
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    });
    await pipeline(createReadStream(target.path), res);
    return true;
  }

  if (path === "/api/workspace/file" && method === "GET") {
    const file = url.searchParams.get("path") ?? "";
    if (file.trim().length === 0) throw new HttpError(400, "path is required");
    sendJson(res, 200, await host.readWorkspaceFile(file));
    return true;
  }

  if (path === "/api/workspace/file" && method === "PUT") {
    // The writer accepts 2 MiB of text; JSON escaping can expand that roughly
    // six-fold (control characters become \uXXXX), so the body limit sits
    // above the worst case instead of silently capping the editor below the
    // documented write limit.
    const body = await readJson(req, 14 * 1024 * 1024);
    const file = textField(body, "path");
    const text = textField(body, "text");
    if (!file) throw new HttpError(400, "path is required");
    if (text === undefined) throw new HttpError(400, "text is required");
    sendJson(res, 200, { file: await host.writeWorkspaceFile(file, text) });
    return true;
  }

  if (path === "/api/workspace/upload" && method === "POST") {
    const boundary = boundaryOf(req.headers["content-type"]?.toString());
    const parts = await readMultipart(req, boundary);
    const file = parts.find((part) => part.field === "file");
    const meta = parts.find((part) => part.field === "path");
    if (!file || file.content.length === 0) throw new HttpError(400, "No file was dropped.");
    if (!meta) throw new HttpError(400, "path is required");
    sendJson(res, 201, await host.uploadWorkspaceFile(meta.content.toString("utf8"), file.filename ?? "upload.bin", file.content));
    return true;
  }

  if (path === "/api/workspace/move" && method === "POST") {
    const body = await readJson(req);
    const from = textField(body, "from");
    const to = textField(body, "to");
    if (!from || !to) throw new HttpError(400, "from and to are required");
    sendJson(res, 200, await host.renameWorkspaceEntry(from, to));
    return true;
  }

  if (path === "/api/workspace/file" && method === "DELETE") {
    const file = url.searchParams.get("path") ?? "";
    const recursive = url.searchParams.get("recursive") === "true";
    if (file.trim().length === 0) throw new HttpError(400, "path is required");
    sendJson(res, 200, await host.deleteWorkspaceEntry(file, recursive));
    return true;
  }

  return false;
};