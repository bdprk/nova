import { BACKGROUND_CONTEXT, withCancel } from "@earendil-works/chord/context";
import type { Conversation } from "@earendil-works/pi-durable";
import type { ServerResponse } from "node:http";
import { sendEvent, sendJson, sseStart, readJson, HttpError, boolField, numberField, textField } from "../http.ts";
import type { RouteHandler, RouteRequest, RouteDeps } from "./types.ts";

/** `/api/conversations` and everything below it, including the live view stream. */
export const handleConversations: RouteHandler = async (request: RouteRequest, deps: RouteDeps) => {
  const { host } = deps;
  const { req, res, url, method, path } = request;

  if (path === "/api/conversations" && method === "GET") {
    sendJson(res, 200, { conversations: await host.listChats(true) });
    return true;
  }

  if (path === "/api/conversations" && method === "POST") {
    const body = await readJson(req);
    const title = textField(body, "title");
    sendJson(res, 201, { conversation: await host.createChat(title) });
    return true;
  }

  const conversationMatch = path.match(/^\/api\/conversations\/([^/]+)(?:\/([^/]+))?$/);
  if (conversationMatch) {
    const id = decodeURIComponent(conversationMatch[1] ?? "");
    const action = conversationMatch[2];
    const conv = await host.conversation(id);

    if (action === "timeline" && method === "GET") {
      const limitRaw = Number(url.searchParams.get("limit") ?? "2000");
      const limit = Number.isFinite(limitRaw) ? Math.min(5_000, Math.max(1, Math.floor(limitRaw))) : 2_000;
      sendJson(res, 200, await host.timeline(id, limit));
      return true;
    }

    if (action === "fork" && method === "POST") {
      const body = await readJson(req);
      const at = numberField(body, "at");
      if (at === undefined) throw new HttpError(400, "at (entry id) is required");
      const chat = await host.forkChat(id, at, textField(body, "title"));
      sendJson(res, 201, { conversation: chat });
      return true;
    }

    if (action === "forge-skill" && method === "POST") {
      const body = await readJson(req);
      const draft = await host.forgeSkillFromChat(id, {
        title: textField(body, "title"),
        rationale: textField(body, "rationale"),
      });
      sendJson(res, 201, { draft });
      return true;
    }

    if (action === "stream" && method === "GET") {
      await streamConversationView(res, conv);
      return true;
    }

    if (action === "messages" && method === "GET") {
      const beforeRaw = url.searchParams.get("before");
      const before = beforeRaw ? Number(beforeRaw) : undefined;
      const limitRaw = url.searchParams.get("limit");
      const limit = limitRaw ? Number(limitRaw) : 60;
      sendJson(res, 200, await host.messages(id, before, limit));
      return true;
    }

    if (action === "messages" && method === "POST") {
      const body = await readJson(req);
      const text = textField(body, "text");
      if (!text) throw new HttpError(400, "text is required");
      const requestId = textField(body, "requestId");
      sendJson(res, 202, await host.submit(id, text, requestId));
      return true;
    }

    if (action === "ask" && method === "POST") {
      const body = await readJson(req);
      const text = textField(body, "text");
      if (!text) throw new HttpError(400, "text is required");
      const timeout = numberField(body, "timeoutMs");
      sendJson(res, 200, await host.ask(id, text, textField(body, "requestId"), timeout));
      return true;
    }

    if (action === "abort" && method === "POST") {
      await host.abort(id);
      sendJson(res, 200, { ok: true });
      return true;
    }

    if (action === "compact" && method === "POST") {
      const body = await readJson(req);
      sendJson(res, 202, { taskId: await host.compact(id, textField(body, "instructions")) });
      return true;
    }

    if (action === undefined && method === "GET") {
      sendJson(res, 200, await host.messages(id));
      return true;
    }

    if (action === undefined && method === "PATCH") {
      const body = await readJson(req);
      const title = textField(body, "title");
      const archived = boolField(body, "archived");
      const modelId = textField(body, "modelId");
      const provider = textField(body, "provider");
      const thinkingLevel = textField(body, "thinkingLevel");
      let agent: Awaited<ReturnType<typeof host.configure>> | undefined;
      if (title !== undefined) await host.setChatTitle(id, title);
      if (archived !== undefined) await host.setArchived(id, archived);
      if (modelId !== undefined || provider !== undefined || thinkingLevel !== undefined) {
        agent = await host.configure(id, { modelId, provider, thinkingLevel });
      }
      sendJson(res, 200, { ok: true, ...(agent ? { agent } : {}) });
      return true;
    }

    if (action === undefined && method === "DELETE") {
      await host.deleteConversation(id);
      sendJson(res, 200, { ok: true });
      return true;
    }
  }

  const botBindMatch = path.match(/^\/api\/conversations\/([^/]+)\/bot$/);
  if (botBindMatch && method === "PUT") {
    const id = decodeURIComponent(botBindMatch[1] ?? "");
    const body = await readJson(req);
    const botId = textField(body, "botId");
    await host.bindConversationBot(id, botId || undefined);
    sendJson(res, 200, { bot: await host.conversationBot(id) });
    return true;
  }

  const groupBindMatch = path.match(/^\/api\/conversations\/([^/]+)\/group$/);
  if (groupBindMatch && method === "PUT") {
    const id = decodeURIComponent(groupBindMatch[1] ?? "");
    const body = await readJson(req);
    const groupId = textField(body, "groupId");
    await host.bindConversationGroup(id, groupId || undefined);
    sendJson(res, 200, { group: await host.conversationGroup(id), bot: await host.conversationBot(id) });
    return true;
  }

  return false;
};

/**
 * Streams one conversation's structural view over SSE.
 *
 * The first frame is a full snapshot; later frames carry only entries newer
 * than the newest id already sent, plus the current conversation and docs.
 * `min`/`max` bound the entry window kept in the live view (not a time debounce);
 * frames go out as soon as pi-durable publishes a commit.
 */
async function streamConversationView(res: ServerResponse, conv: Conversation): Promise<void> {
  const cancel = withCancel(BACKGROUND_CONTEXT);
  const watch = await conv.watch(cancel.context, { min: 60, max: 140 });
  let newest = 0;
  for (const entry of watch.value.entries) newest = Math.max(newest, entry.id);
  sseStart(res);
  sendEvent(res, "view", {
    mode: "full",
    entries: watch.value.entries,
    conversation: watch.value.conversation,
    docs: watch.value.docs,
    before: watch.value.before,
  });
  // Documents are immutable snapshots: unchanged docs keep the same reference
  // between frames, so a token frame only carries `pi.live` instead of the
  // whole doc bundle over a remote link.
  const sentDocs = new Map<string, unknown>(Object.entries(watch.value.docs));
  let closed = false;
  const cleanup = () => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    cancel.cancel("client disconnected");
    void watch.stop();
  };
  const heartbeat = setInterval(() => {
    if (!res.writableEnded) res.write(": ping\n\n");
  }, 20_000);
  res.on("close", cleanup);
  res.on("error", cleanup);
  watch.start(async (call) => {
    if (closed) return;
    if (call.kind === "failed") {
      sendEvent(res, "error", { message: String(call.error) });
      cleanup();
      res.end();
      return;
    }
    if (call.kind !== "value") return;
    const fresh = call.value.entries.filter((entry) => entry.id > newest);
    if (fresh.length > 0) newest = fresh[fresh.length - 1]?.id ?? newest;
    const docs: Record<string, unknown> = {};
    for (const [kind, value] of Object.entries(call.value.docs)) {
      if (sentDocs.get(kind) !== value) {
        docs[kind] = value;
        sentDocs.set(kind, value);
      }
    }
    for (const kind of [...sentDocs.keys()]) {
      if (!(kind in call.value.docs)) {
        docs[kind] = null;
        sentDocs.delete(kind);
      }
    }
    sendEvent(res, "view", {
      mode: fresh.length > 0 ? "append" : "docs",
      entries: fresh,
      conversation: call.value.conversation,
      ...(Object.keys(docs).length > 0 ? { docs } : {}),
      before: call.value.before,
    });
  });
}
