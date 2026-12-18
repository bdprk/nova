import { HttpError, boolField, numberField, readJson, sendJson, textField } from "../http.ts";
import type { RoutineSchedule } from "../docs.ts";
import type { RouteHandler, RouteRequest, RouteDeps } from "./types.ts";

/**
 * Time-based work and everything the user has to answer: reminders, routines,
 * approvals, notifications, and the session usage counter.
 */
export const handleWork: RouteHandler = async (request: RouteRequest, deps: RouteDeps) => {
  const { host } = deps;
  const { req, res, method, path } = request;

  if (path === "/api/reminders" && method === "GET") {
    sendJson(res, 200, await host.reminders());
    return true;
  }
  if (path === "/api/reminders" && method === "POST") {
    const body = await readJson(req);
    const conversationId = textField(body, "conversationId");
    const text = textField(body, "text");
    const dueAt = numberField(body, "dueAt");
    if (!conversationId) throw new HttpError(400, "conversationId is required");
    if (!text) throw new HttpError(400, "text is required");
    if (dueAt === undefined) throw new HttpError(400, "dueAt is required");
    sendJson(res, 201, { reminder: await host.addReminder(conversationId, text, dueAt) });
    return true;
  }
  const reminderMatch = path.match(/^\/api\/reminders\/([^/]+)\/cancel$/);
  if (reminderMatch && method === "POST") {
    const cancelled = await host.cancelReminder(decodeURIComponent(reminderMatch[1] ?? ""));
    if (!cancelled) throw new HttpError(404, "Unknown or already cancelled reminder");
    sendJson(res, 200, { ok: true });
    return true;
  }

  if (path === "/api/routines" && method === "GET") {
    sendJson(res, 200, await host.routines());
    return true;
  }
  if (path === "/api/routines" && method === "POST") {
    const body = await readJson(req);
    const conversationId = textField(body, "conversationId");
    const title = textField(body, "title");
    const prompt = textField(body, "prompt");
    const schedule = body.schedule;
    if (!conversationId) throw new HttpError(400, "conversationId is required");
    if (!title) throw new HttpError(400, "title is required");
    if (!prompt) throw new HttpError(400, "prompt is required");
    if (schedule === null || typeof schedule !== "object" || Array.isArray(schedule)) {
      throw new HttpError(400, "schedule is required");
    }
    const raw = schedule as Record<string, unknown>;
    let parsed: RoutineSchedule;
    if (raw.kind === "daily" && typeof raw.time === "string") {
      parsed = { kind: "daily", time: raw.time };
    } else if (raw.kind === "interval" && typeof raw.minutes === "number") {
      parsed = { kind: "interval", minutes: raw.minutes };
    } else if (raw.kind === "once" && typeof raw.at === "number") {
      parsed = { kind: "once", at: raw.at };
    } else {
      throw new HttpError(400, "schedule must be {kind:'daily',time} | {kind:'interval',minutes} | {kind:'once',at}");
    }
    sendJson(res, 201, { routine: await host.addRoutine(conversationId, title, prompt, parsed) });
    return true;
  }
  const routineMatch = path.match(/^\/api\/routines\/([^/]+)\/cancel$/);
  if (routineMatch && method === "POST") {
    const cancelled = await host.cancelRoutine(decodeURIComponent(routineMatch[1] ?? ""));
    if (!cancelled) throw new HttpError(404, "Unknown or already cancelled routine");
    sendJson(res, 200, { ok: true });
    return true;
  }

  if (path === "/api/approvals" && method === "GET") {
    sendJson(res, 200, await host.approvals());
    return true;
  }

  if (path === "/api/handoffs" && method === "GET") {
    sendJson(res, 200, { items: await host.handoffs.list() });
    return true;
  }
  const approvalMatch = path.match(/^\/api\/approvals\/([^/]+)\/decision$/);
  if (approvalMatch && method === "POST") {
    const body = await readJson(req);
    const allow = boolField(body, "allow");
    if (allow === undefined) throw new HttpError(400, "allow is required");
    // How far the trust reaches: this call, this session, or permanently.
    const raw = textField(body, "scope");
    const scope = raw === "session" || raw === "always" ? raw : "once";
    const actionId = textField(body, "actionId");
    sendJson(res, 200, await host.decideApproval(decodeURIComponent(approvalMatch[1] ?? ""), allow, scope, actionId));
    return true;
  }

  if (path === "/api/notifications" && method === "GET") {
    sendJson(res, 200, await host.notifications());
    return true;
  }
  if (path === "/api/notifications/read" && method === "POST") {
    await host.markNotificationsRead();
    sendJson(res, 200, { ok: true });
    return true;
  }

  if (path === "/api/usage" && method === "GET") {
    sendJson(res, 200, await host.usage());
    return true;
  }

  return false;
};