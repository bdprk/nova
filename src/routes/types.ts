import type { IncomingMessage, ServerResponse } from "node:http";
import type { NovaConfig } from "../config.ts";
import type { AgentHost } from "../host.ts";

/**
 * One API request, already parsed.
 *
 * The dispatcher resolves `method`/`path`/`url` once so a module does not
 * repeat `req.method ?? "GET"` or rebuild a URL, and so the module order in
 * `routes/index.ts` is the only place routing precedence lives.
 */
export type RouteRequest = {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly url: URL;
  readonly method: string;
  readonly path: string;
};

/** What every route module may reach: one account's host and the config it runs with. */
export type RouteDeps = {
  readonly host: AgentHost;
  readonly config: NovaConfig;
};

/**
 * Returns `true` when the request was answered.
 *
 * A module that does not match the path must return `false` without touching
 * the response, so the dispatcher can try the next one. A module that matched
 * is expected to end the response (or start an SSE stream and attach its own
 * cleanup); throwing an `HttpError` is also fine, and the server maps it.
 */
export type RouteHandler = (request: RouteRequest, deps: RouteDeps) => Promise<boolean>;

/** Runs every handler in order and reports whether one of them answered. */
export async function runFirstMatch(
  handlers: readonly RouteHandler[],
  request: RouteRequest,
  deps: RouteDeps,
): Promise<boolean> {
  for (const handler of handlers) {
    if (await handler(request, deps)) return true;
  }
  return false;
}