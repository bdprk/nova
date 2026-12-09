import { CanvasError, CanvasNotFoundError, CANVAS_RESPONSE_CSP, listCanvases, readCanvas } from "../canvases/canvas.ts";
import { NotFoundError } from "../errors.ts";
import { HttpError, sendJson } from "../http.ts";
import type { RouteDeps, RouteHandler, RouteRequest } from "./types.ts";

/**
 * Canvases: the list the drawer reads, and the sandboxed page itself.
 *
 * The preview is served with an opaque origin (`sandbox allow-scripts`) and a
 * policy that denies every network destination. That means the same route can
 * back both the in-app iframe and "open in a new tab" without giving a
 * model-authored page access to the session, the API, or the internet.
 */
export const handleCanvases: RouteHandler = async (request: RouteRequest, deps: RouteDeps) => {
  const { host } = deps;
  const { res, url, method, path } = request;

  if (path === "/api/canvases" && method === "GET") {
    sendJson(res, 200, { items: await listCanvases(host.config.workspaceDir) });
    return true;
  }

  if (path === "/api/canvases/preview" && method === "GET") {
    const id = url.searchParams.get("id") ?? "";
    if (id.trim().length === 0) throw new HttpError(400, "id is required");
    let canvas;
    try {
      canvas = await readCanvas(host.config.workspaceDir, id);
    } catch (error) {
      if (error instanceof CanvasNotFoundError) throw new NotFoundError(error.message);
      if (error instanceof CanvasError) throw new HttpError(400, error.message);
      throw error;
    }
    const body = canvas.html;
    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "content-length": Buffer.byteLength(body),
      "cache-control": "no-store",
      "content-security-policy": CANVAS_RESPONSE_CSP,
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
    });
    res.end(body);
    return true;
  }

  return false;
};