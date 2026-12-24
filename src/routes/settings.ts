import { HttpError, numberField, objectField, readJson, sendJson, stringArrayField, textField } from "../http.ts";
import type { GoalStatus } from "../goals/types.ts";
import type { PolicyConfig, PermissionMode } from "../policy/engine.ts";
import { PolicyConfigError } from "../policy/engine.ts";
import { GoalError } from "../goals/service.ts";
import type { RouteHandler, RouteRequest, RouteDeps } from "./types.ts";

/**
 * Settings the account owner controls: the policy rule list, the persona, the
 * sandbox mode, and durable multi-turn goals.
 */
export const handleSettings: RouteHandler = async (request: RouteRequest, deps: RouteDeps) => {
  const { host, config } = deps;
  const { req, res, method, path } = request;

  if (path === "/api/policy" && method === "GET") {
    sendJson(res, 200, { policy: host.policy.getConfig() });
    return true;
  }

  const PERMISSION_MODES: readonly PermissionMode[] = ["ask", "allow", "plan"];

  if (path === "/api/permission-mode" && method === "GET") {
    sendJson(res, 200, { mode: host.policy.getPermissionMode() });
    return true;
  }

  if (path === "/api/permission-mode" && method === "PUT") {
    const body = await readJson(req);
    const mode = textField(body, "mode");
    if (!mode || !(PERMISSION_MODES as readonly string[]).includes(mode)) {
      throw new HttpError(400, "mode must be ask, allow, or plan");
    }
    host.policy.setPermissionMode(mode as PermissionMode);
    host.events.log("permission_mode.changed", { mode });
    sendJson(res, 200, { mode: host.policy.getPermissionMode() });
    return true;
  }

  if (path === "/api/policy" && method === "PUT") {
    const body = await readJson(req);
    const policy = objectField(body, "policy") ?? body;
    try {
      await host.policy.save(policy as PolicyConfig);
    } catch (error) {
      if (error instanceof PolicyConfigError) throw new HttpError(400, error.message);
      throw error;
    }
    host.events.log("policy.updated");
    sendJson(res, 200, { policy: host.policy.getConfig() });
    return true;
  }

  if (path === "/api/persona" && method === "GET") {
    sendJson(res, 200, {
      persona: host.persona,
      // Instance defaults, so the UI can show what "empty" falls back to.
      defaults: { displayName: config.displayName, instructions: config.persona ?? null },
    });
    return true;
  }

  if (path === "/api/persona" && method === "PUT") {
    const body = await readJson(req);
    const saved = await host.updatePersona(body);
    sendJson(res, 200, { persona: host.persona, saved });
    return true;
  }

  if (path === "/api/sandbox" && method === "GET") {
    sendJson(res, 200, { sandbox: host.sandbox.status() });
    return true;
  }

  if (path === "/api/sandbox/probe" && method === "POST") {
    const result = await host.sandbox.probe();
    sendJson(res, result.ok ? 200 : 502, result);
    return true;
  }

  if (path === "/api/goals" && method === "GET") {
    sendJson(res, 200, await host.goals());
    return true;
  }

  if (path === "/api/goals" && method === "POST") {
    const body = await readJson(req);
    const title = textField(body, "title");
    const objective = textField(body, "objective");
    if (!title || !objective) throw new HttpError(400, "title and objective are required");
    try {
      const goal = await host.createGoal({
        title,
        objective,
        criteria: stringArrayField(body, "criteria") ?? [],
        turns: numberField(body, "turns"),
        minutes: numberField(body, "minutes"),
        conversationId: textField(body, "conversationId"),
      });
      sendJson(res, 201, { goal });
    } catch (error) {
      if (error instanceof GoalError) throw new HttpError(400, error.message);
      throw error;
    }
    return true;
  }

  const goalMatch = path.match(/^\/api\/goals\/([^/]+)(?:\/([^/]+))?$/);
  if (goalMatch) {
    const id = decodeURIComponent(goalMatch[1] ?? "");
    const action = goalMatch[2];
    try {
      if (action === undefined && method === "DELETE") {
        const removed = await host.deleteGoal(id);
        if (!removed) throw new HttpError(404, "Unknown goal");
        sendJson(res, 200, { ok: true });
        return true;
      }
      if (action === "criterion" && method === "POST") {
        const body = await readJson(req);
        const criterionId = textField(body, "criterionId");
        const done = typeof body.done === "boolean" ? body.done : undefined;
        if (!criterionId || done === undefined) throw new HttpError(400, "criterionId and done are required");
        sendJson(res, 200, { goal: await host.toggleGoalCriterion(id, criterionId, done) });
        return true;
      }
      if (action === "evidence" && method === "POST") {
        const body = await readJson(req);
        const text = textField(body, "text");
        if (!text) throw new HttpError(400, "text is required");
        const kind = textField(body, "kind") ?? "note";
        if (!["note", "link", "file", "check"].includes(kind)) throw new HttpError(400, "unknown evidence kind");
        sendJson(res, 200, {
          goal: await host.addGoalEvidence(id, text, kind as "note" | "link" | "file" | "check"),
        });
        return true;
      }
      if (action === "status" && method === "POST") {
        const body = await readJson(req);
        const status = textField(body, "status");
        if (!status) throw new HttpError(400, "status is required");
        sendJson(res, 200, {
          goal: await host.setGoalStatus(id, status as GoalStatus, textField(body, "note")),
        });
        return true;
      }
    } catch (error) {
      if (error instanceof GoalError) throw new HttpError(400, error.message);
      throw error;
    }
  }

  return false;
};