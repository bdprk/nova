import { HttpError, numberField, readJson, sendJson, textField } from "../http.ts";
import type { FeedbackValue } from "../feedback/types.ts";
import type { RouteHandler, RouteRequest, RouteDeps } from "./types.ts";

const VALUES: readonly FeedbackValue[] = ["helpful", "not_helpful"];

function limitOf(url: URL, fallback: number): number {
  const raw = Number(url.searchParams.get("limit") ?? fallback);
  return Number.isFinite(raw) ? Math.min(10_000, Math.max(1, Math.floor(raw))) : fallback;
}

/**
 * Message feedback and its optional export.
 *
 * The vote lives on the account shard; the export is a download or a
 * background sink. Neither path reads the transcript, so a feedback request
 * cannot leak prompt or answer text into an external service.
 */
export const handleFeedback: RouteHandler = async (request: RouteRequest, deps: RouteDeps) => {
  const { host } = deps;
  const { req, res, url, method, path } = request;

  if (path === "/api/feedback" && method === "GET") {
    const items = await host.feedbackItems(limitOf(url, 5_000));
    sendJson(res, 200, { items, counts: await host.feedbackCounts() });
    return true;
  }

  if (path === "/api/feedback/export" && method === "GET") {
    const items = await host.feedbackItems(10_000);
    const body = JSON.stringify({ version: 1, exportedAt: Date.now(), items }, null, 2);
    res.writeHead(200, {
      "content-type": "application/json; charset=utf-8",
      "content-disposition": `attachment; filename="nova-feedback-${new Date().toISOString().slice(0, 10)}.json"`,
      "cache-control": "no-store",
      "content-length": Buffer.byteLength(body),
    });
    res.end(body);
    return true;
  }

  if (path === "/api/feedback/retry" && method === "POST") {
    const queued = await host.retryFeedbackExport();
    sendJson(res, 200, { queued, counts: await host.feedbackCounts() });
    return true;
  }

  const listMatch = path.match(/^\/api\/conversations\/([^/]+)\/feedback$/);
  if (listMatch && method === "GET") {
    const conversationId = decodeURIComponent(listMatch[1] ?? "");
    sendJson(res, 200, { items: await host.feedbackForChat(conversationId, limitOf(url, 1_000)) });
    return true;
  }

  const voteMatch = path.match(/^\/api\/conversations\/([^/]+)\/messages\/(\d+)\/feedback$/);
  if (voteMatch && method === "PUT") {
    const conversationId = decodeURIComponent(voteMatch[1] ?? "");
    const entryId = Number(voteMatch[2]);
    if (!Number.isInteger(entryId) || entryId <= 0) throw new HttpError(400, "entryId must be a positive integer");
    const body = await readJson(req);
    const value = textField(body, "value");
    if (!VALUES.includes(value as FeedbackValue)) {
      throw new HttpError(400, `value must be one of ${VALUES.join(", ")}`);
    }
    const feedback = await host.setMessageFeedback(conversationId, entryId, {
      value: value as FeedbackValue,
      requestId: textField(body, "requestId"),
      expectedVersion: numberField(body, "expectedVersion"),
    });
    sendJson(res, 200, { feedback });
    return true;
  }

  return false;
};