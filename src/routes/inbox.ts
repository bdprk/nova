import { sendJson, HttpError, numberField, readJson } from "../http.ts";
import type { RouteHandler, RouteRequest, RouteDeps } from "./types.ts";

/**
 * The activity inbox: what needs the owner, and what they did about it.
 *
 * The list is a projection over committed state (see `inbox/service.ts`), so
 * `GET` is a read and never creates anything. The two decisions it accepts are
 * `done` and `snooze`, both stored on `nova.inbox` so a restart keeps them.
 */
export const handleInbox: RouteHandler = async (request: RouteRequest, deps: RouteDeps) => {
  const { host } = deps;
  const { req, res, method, path } = request;

  if (path === "/api/inbox" && method === "GET") {
    sendJson(res, 200, await host.inbox());
    return true;
  }

  if (path === "/api/heartbeat" && method === "GET") {
    sendJson(res, 200, await host.heartbeatStatus());
    return true;
  }

  if (path === "/api/heartbeat" && method === "POST") {
    // Manual trigger, for the settings panel's "check now" and for tests. It is
    // the same decision the scheduler makes, so a manual run cannot tell a
    // different story.
    sendJson(res, 200, await host.heartbeat());
    return true;
  }

  const match = path.match(/^\/api\/inbox\/([^/]+)\/(done|snooze)$/);
  if (match && method === "POST") {
    const id = decodeURIComponent(match[1] ?? "");
    const action = match[2] as "done" | "snooze";
    let until: number | undefined;
    if (action === "snooze") {
      const body = await readJson(req);
      until = numberField(body, "until");
      if (until !== undefined && !Number.isFinite(until)) throw new HttpError(400, "until must be epoch ms");
    }
    const result = await host.decideInbox(id, action, until);
    sendJson(res, 200, { ...result, inbox: await host.inbox() });
    return true;
  }

  return false;
};