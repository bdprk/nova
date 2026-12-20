import { HttpError, readJson, sendJson } from "../http.ts";
import type { RouteHandler, RouteRequest, RouteDeps } from "./types.ts";

/** MCP server status, tool discovery, and the OAuth sign-in dance. */
export const handleMcp: RouteHandler = async (request: RouteRequest, deps: RouteDeps) => {
  const { host } = deps;
  const { req, res, method, path } = request;

  if (path === "/api/mcp" && method === "GET") {
    sendJson(res, 200, { servers: host.mcp.getStatuses() });
    return true;
  }

  const connectMatch = path.match(/^\/api\/mcp\/([^/]+)\/connect$/);
  if (connectMatch && method === "POST") {
    const name = decodeURIComponent(connectMatch[1] ?? "");
    await host.mcp.connect(name);
    sendJson(res, 200, { servers: host.mcp.getStatuses() });
    return true;
  }

  const toolsMatch = path.match(/^\/api\/mcp\/([^/]+)\/tools$/);
  if (toolsMatch && method === "GET") {
    const name = decodeURIComponent(toolsMatch[1] ?? "");
    sendJson(res, 200, { tools: await host.mcp.listTools(name) });
    return true;
  }

  const signInMatch = path.match(/^\/api\/mcp\/([^/]+)\/sign-in$/);
  if (signInMatch && method === "POST") {
    const name = decodeURIComponent(signInMatch[1] ?? "");
    const result = await host.mcp.startSignIn(name);
    host.events.log("mcp.sign_in_started", { name, authorized: result.authorized });
    sendJson(res, 200, result);
    return true;
  }

  const signInCompleteMatch = path.match(/^\/api\/mcp\/([^/]+)\/sign-in\/complete$/);
  if (signInCompleteMatch && method === "POST") {
    const name = decodeURIComponent(signInCompleteMatch[1] ?? "");
    const body = await readJson(req);
    const redirectUrl = typeof body.redirectUrl === "string" ? body.redirectUrl.trim() : "";
    if (redirectUrl === "") throw new HttpError(400, "redirectUrl is required");
    try {
      await host.mcp.completeSignIn(name, redirectUrl);
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(400, error instanceof Error ? error.message : String(error));
    }
    host.events.log("mcp.signed_in", { name });
    sendJson(res, 200, { servers: host.mcp.getStatuses() });
    return true;
  }

  const signOutMatch = path.match(/^\/api\/mcp\/([^/]+)\/sign-out$/);
  if (signOutMatch && method === "POST") {
    const name = decodeURIComponent(signOutMatch[1] ?? "");
    await host.mcp.signOut(name);
    host.events.log("mcp.signed_out", { name });
    sendJson(res, 200, { servers: host.mcp.getStatuses() });
    return true;
  }

  return false;
};