import { HttpError, readJson, sendJson, stringArrayField, textField } from "../http.ts";
import type { RouteHandler, RouteRequest, RouteDeps } from "./types.ts";

/** The `SKILL.md` registry, and the drafts Skill Forge writes but does not enable. */
export const handleSkills: RouteHandler = async (request: RouteRequest, deps: RouteDeps) => {
  const { host } = deps;
  const { req, res, method, path } = request;

  if (path === "/api/skills" && method === "GET") {
    sendJson(res, 200, { skills: await host.skills.list(), errors: host.skills.listErrors() });
    return true;
  }

  if (path === "/api/skills" && method === "POST") {
    const body = await readJson(req);
    if (body.id !== undefined && typeof body.id !== "string") throw new HttpError(400, "id must be a string");
    const name = textField(body, "name");
    const description = textField(body, "description");
    const instructions = textField(body, "instructions");
    if (!name || !description || !instructions) {
      throw new HttpError(400, "name, description and instructions are required");
    }
    const skill = await host.skills.create({
      id: textField(body, "id"),
      name,
      description,
      instructions,
      tags: stringArrayField(body, "tags") ?? [],
      allowedTools: stringArrayField(body, "allowedTools") ?? [],
    });
    host.events.log("skill.created", { id: skill.id });
    sendJson(res, 201, { skill });
    return true;
  }

  const skillMatch = path.match(/^\/api\/skills\/([^/]+)$/);
  if (skillMatch && method === "GET") {
    const id = decodeURIComponent(skillMatch[1] ?? "");
    const skill = await host.skills.get(id);
    if (!skill) throw new HttpError(404, "Unknown skill");
    sendJson(res, 200, { skill, body: await host.skills.read(id) });
    return true;
  }
  if (skillMatch && method === "DELETE") {
    const id = decodeURIComponent(skillMatch[1] ?? "");
    const removed = await host.skills.remove(id);
    if (!removed) throw new HttpError(404, "Unknown skill");
    host.events.log("skill.deleted", { id });
    sendJson(res, 200, { ok: true });
    return true;
  }

  if (path === "/api/skill-drafts" && method === "GET") {
    sendJson(res, 200, { drafts: await host.skillDrafts() });
    return true;
  }
  const draftMatch = path.match(/^\/api\/skill-drafts\/([^/]+)(?:\/(approve|discard))?$/);
  if (draftMatch) {
    const id = decodeURIComponent(draftMatch[1] ?? "");
    const action = draftMatch[2];
    if (action === "approve" && method === "POST") {
      sendJson(res, 200, { draft: await host.approveSkillDraft(id) });
      return true;
    }
    if (action === "discard" && method === "POST") {
      sendJson(res, 200, { draft: await host.discardSkillDraft(id) });
      return true;
    }
    if (action === undefined && method === "DELETE") {
      const removed = await host.forge.remove(id);
      if (!removed) throw new HttpError(404, "Unknown draft");
      sendJson(res, 200, { ok: true });
      return true;
    }
  }

  return false;
};