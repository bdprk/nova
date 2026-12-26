import { HttpError, numberField, readJson, sendJson, stringArrayField, textField } from "../http.ts";
import type { MemoryKind, MemoryScope } from "../memory/types.ts";
import type { RouteHandler, RouteRequest, RouteDeps } from "./types.ts";

/**
 * Long-term memory: list, add, edit, forget, export, import, and transcript search.
 *
 * The fixed sub-paths (`export`, `import`) are matched before the `:id` route
 * on purpose: this is a hand-written if-chain, so order is precedence, and
 * `/api/memory/export` would otherwise be read as a memory id called "export".
 */
export const handleMemory: RouteHandler = async (request: RouteRequest, deps: RouteDeps) => {
  const { host } = deps;
  const { req, res, url, method, path } = request;

  if (path === "/api/memory" && method === "GET") {
    const kind = url.searchParams.get("kind") ?? undefined;
    const scope = url.searchParams.get("scope") ?? undefined;
    const query = url.searchParams.get("q") ?? undefined;
    const limitRaw = url.searchParams.get("limit");
    // A malformed limit (limit=abc) must fall back to the default instead of
    // travelling on as NaN: NaN poisons every Math.min/slice below into an
    // empty result list.
    const limit = limitRaw !== null && limitRaw.trim() !== "" && Number.isFinite(Number(limitRaw))
      ? Number(limitRaw)
      : undefined;
    // The scoping fields are the caller saying "show me what this bot in this
    // chat may see". Omitting them is the drawer's path: the account owner
    // looking at the whole store. Dropping them here would make every read look
    // unscoped, which is exactly the bug this list exists to prevent.
    const scopedParam = url.searchParams.get("scoped");
    sendJson(
      res,
      200,
      await host.memory({
        query,
        kind: kind as MemoryKind | undefined,
        scope: scope as MemoryScope | undefined,
        limit,
        ...(url.searchParams.get("conversationId") ? { conversationId: url.searchParams.get("conversationId")! } : {}),
        ...(url.searchParams.get("botId") ? { botId: url.searchParams.get("botId")! } : {}),
        ...(url.searchParams.get("groupId") ? { groupId: url.searchParams.get("groupId")! } : {}),
        ...(scopedParam === null ? {} : { scoped: scopedParam !== "false" }),
      }),
    );
    return true;
  }

  if (path === "/api/memory" && method === "POST") {
    const body = await readJson(req);
    const text = textField(body, "text");
    if (!text) throw new HttpError(400, "text is required");
    const tags = stringArrayField(body, "tags") ?? [];
    const item = await host.addMemory(text, tags, {
      kind: textField(body, "kind") as MemoryKind | undefined,
      scope: textField(body, "scope") as MemoryScope | undefined,
      confidence: numberField(body, "confidence"),
      conversationId: textField(body, "conversationId"),
      // Optional explicit owners, for a caller that knows them. Left out, the
      // host resolves them from the conversation binding.
      botId: textField(body, "botId"),
      groupId: textField(body, "groupId"),
      supersedes: stringArrayField(body, "supersedes"),
    });
    sendJson(res, 201, {
      item,
      fact: { id: item.id, text: item.text, tags: item.tags, createdAt: item.createdAt, updatedAt: item.updatedAt },
    });
    return true;
  }

  if (path === "/api/memory/about" && method === "GET") {
    sendJson(res, 200, await host.memoryAbout());
    return true;
  }

  if (path === "/api/memory/export" && method === "GET") {
    const exported = await host.exportMemory();
    res.writeHead(200, {
      "content-type": "application/json; charset=utf-8",
      "content-disposition": `attachment; filename="nova-memory-${new Date().toISOString().slice(0, 10)}.json"`,
      "cache-control": "no-store",
    });
    res.end(JSON.stringify(exported, null, 2));
    return true;
  }

  const decisionMatch = path.match(/^\/api\/memory\/([^/]+)\/(accept|reject)$/);
  if (decisionMatch && method === "POST") {
    const id = decodeURIComponent(decisionMatch[1] ?? "");
    const action = decisionMatch[2];
    const result = await host.decideMemoryProposal(id, action === "accept");
    if (result.status === "unknown") throw new HttpError(404, "Unknown memory proposal");
    sendJson(res, 200, result);
    return true;
  }

  if (path === "/api/memory/import" && method === "POST") {
    const body = await readJson(req);
    const payload = body.items !== undefined ? body : body.data;
    const result = await host.importMemory(payload);
    sendJson(res, 200, {
      imported: result.imported,
      skipped: result.skipped,
      errors: result.errors,
      items: result.items,
    });
    return true;
  }

  const memoryMatch = path.match(/^\/api\/memory\/([^/]+)$/);
  if (memoryMatch && method === "PATCH") {
    const body = await readJson(req);
    const validUntilRaw = body.validUntil;
    const updated = await host.updateMemory(decodeURIComponent(memoryMatch[1] ?? ""), {
      text: textField(body, "text"),
      tags: stringArrayField(body, "tags"),
      kind: textField(body, "kind") as MemoryKind | undefined,
      confidence: numberField(body, "confidence"),
      validUntil: validUntilRaw === null ? null : numberField(body, "validUntil"),
    });
    if (!updated) throw new HttpError(404, "Unknown memory");
    sendJson(res, 200, { item: updated });
    return true;
  }

  if (memoryMatch && method === "DELETE") {
    const removed = await host.deleteMemory(decodeURIComponent(memoryMatch[1] ?? ""));
    if (!removed) throw new HttpError(404, "Unknown memory fact");
    sendJson(res, 200, { ok: true });
    return true;
  }

  if (path === "/api/search" && method === "GET") {
    const query = (url.searchParams.get("q") ?? "").trim();
    const limitRaw = Number(url.searchParams.get("limit") ?? "40");
    sendJson(res, 200, await host.searchTranscripts(query, Number.isFinite(limitRaw) ? limitRaw : 40));
    return true;
  }

  return false;
};