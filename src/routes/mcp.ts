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

  if (path === "/api/mcp/servers" && method === "PUT") {
    const body = await readJson(req);
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name) throw new HttpError(400, "name is required");
    const transport = body.transport === "stdio" ? "stdio" : "http";
    const entry: Record<string, unknown> = {};
    if (typeof body.description === "string" && body.description.trim() !== "") {
      entry.description = body.description.trim();
    }
    if (transport === "stdio") {
      const command = typeof body.command === "string" ? body.command.trim() : "";
      if (!command) throw new HttpError(400, "command is required for a stdio server");
      entry.command = command;
      if (typeof body.args === "string" && body.args.trim() !== "") {
        entry.args = body.args.trim().split(/\s+/);
      } else if (Array.isArray(body.args)) {
        entry.args = body.args.map((value) => String(value));
      }
    } else {
      const url = typeof body.url === "string" ? body.url.trim() : "";
      if (!url) throw new HttpError(400, "url is required for an HTTP server");
      entry.url = url;
      if (body.headers !== undefined) {
        if (typeof body.headers !== "object" || body.headers === null || Array.isArray(body.headers)) {
          throw new HttpError(400, "headers must be an object");
        }
        entry.headers = body.headers;
      }
    }
    if (body.enabled === false) entry.enabled = false;
    await host.mcp.saveServer(name, entry);
    let connectError: string | undefined;
    if (body.enabled !== false) {
      try {
        await host.mcp.connect(name);
      } catch (error) {
        connectError = error instanceof Error ? error.message : String(error);
      }
    }
    host.events.log("mcp.server_saved", { name, transport });
    sendJson(res, 200, { servers: host.mcp.getStatuses(), ...(connectError ? { error: connectError } : {}) });
    return true;
  }

  const serverMatch = path.match(/^\/api\/mcp\/servers\/([^/]+)$/);
  if (serverMatch && method === "DELETE") {
    const name = decodeURIComponent(serverMatch[1] ?? "");
    await host.mcp.removeServer(name);
    host.events.log("mcp.server_removed", { name });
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