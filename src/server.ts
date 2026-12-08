import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { extname, join, resolve } from "node:path";
import { BACKGROUND_CONTEXT, withCancel } from "@earendil-works/chord/context";
import type { AgentHost } from "./host.ts";
import { NotFoundError } from "./errors.ts";
import {
  HttpError,
  boolField,
  numberField,
  objectField,
  readJson,
  sendEvent,
  sendJson,
  sseStart,
  stringArrayField,
  textField,
} from "./http.ts";
import { AuthService, AuthError } from "./auth/service.ts";
import { HostRegistry } from "./host-registry.ts";
import { handleAuthRoutes, authErrorToHttp, type AuthContext } from "./auth/routes.ts";
import { parseCookies, SESSION_COOKIE, CSRF_HEADER } from "./auth/session.ts";
import { AuthStore } from "./auth/store.ts";
import { CSRF_COOKIE } from "./auth/csrf.ts";
import { ChatsDoc, GoalsDoc, MemoryDoc, NotificationsDoc, RemindersDoc, RoutinesDoc, ApprovalsDoc, type ApprovalsState, type ChatsState, type GoalsState, type MemoryState, type NotificationsState, type RemindersState, type RoutinesState } from "./docs.ts";
import { ShardScheduler } from "./scheduler.ts";
import { ModelNotConfiguredError } from "./models.ts";
import type { JsonObject, Observation, Observer } from "@earendil-works/pi-durable";
import { loadConfig, type NovaConfig } from "./config.ts";
import type { ChannelId } from "./channels/types.ts";
import type { MemoryKind, MemoryScope } from "./memory/types.ts";
import { WorkspaceNotFoundError, WorkspacePathError } from "./workspace/paths.ts";

const WEB_DIR = resolve(import.meta.dirname, "..", "web");

type SseClient = {
  readonly res: ServerResponse;
  cleanup(): void;
};

function serveStatic(req: IncomingMessage, res: ServerResponse, pathname: string): boolean {
  const files: Record<string, string> = {
    "/": "index.html",
    "/index.html": "index.html",
    "/app.js": "app.js",
    "/styles.css": "styles.css",
    "/favicon.svg": "favicon.svg",
    "/icon.png": "icon.png",
    "/manifest.webmanifest": "manifest.webmanifest",
    "/sw.js": "sw.js",
  };
  let file = files[pathname];
  if (!file && pathname.startsWith("/fonts/")) {
    const name = pathname.slice("/fonts/".length);
    if (!/^[A-Za-z0-9._-]+\.(woff2|txt)$/.test(name)) {
      res.writeHead(404).end("Not found");
      return true;
    }
    file = `fonts/${name}`;
  }
  if (!file) return false;
  const target = join(WEB_DIR, file);
  if (!existsSync(target) || !statSync(target).isFile()) {
    res.writeHead(404).end("Not found");
    return true;
  }
  const mime: Record<string, string> = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".svg": "image/svg+xml",
    ".webmanifest": "application/manifest+json",
    ".woff2": "font/woff2",
    ".txt": "text/plain; charset=utf-8",
  };
  res.writeHead(200, {
    "content-type": mime[extname(target)] ?? "application/octet-stream",
    "cache-control": "no-cache",
  });
  createReadStream(target).pipe(res);
  return true;
}

async function handleApi(
  host: AgentHost,
  config: NovaConfig,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
): Promise<void> {
  const path = url.pathname;
  const method = req.method ?? "GET";

  if (method === "GET" && path === "/api/health") {
    const sandbox = host.sandbox.status();
    sendJson(res, 200, {
      ok: true,
      name: "nova",
      provider: host.setup.providerId,
      model: host.setup.modelId,
      modelName: host.setup.modelName,
      thinkingLevel: host.setup.thinkingLevel,
      source: host.setup.source,
      storage: host.storagePath,
      workspace: config.workspaceDir,
      sandbox: {
        mode: sandbox.mode,
        available: sandbox.available,
        isolated: sandbox.isolated,
        label: sandbox.label,
        detail: sandbox.detail,
      },
      uptimeMs: Math.round(process.uptime() * 1_000),
    });
    return;
  }

  if (method === "GET" && path === "/api/bootstrap") {
    const [conversations, models, memory, reminders, routines, approvals, notifications, usage, channelLinks, goals, skillDrafts, bots, groups] = await Promise.all([
      host.listChats(true),
      Promise.resolve(host.setup.modelsInfo),
      host.memory(),
      host.reminders(),
      host.routines(),
      host.approvals(),
      host.notifications(),
      host.usage(),
      host.channelLinks(),
      host.goals(),
      host.skillDrafts(),
      host.bots(),
      host.groups(),
    ]);
    const sandbox = host.sandbox.status();
    sendJson(res, 200, {
      health: {
        ok: true,
        provider: host.setup.providerId,
        model: host.setup.modelId,
        modelName: host.setup.modelName,
        thinkingLevel: host.setup.thinkingLevel,
        storage: host.storagePath,
        workspace: config.workspaceDir,
        source: host.setup.source,
        sandbox: {
          mode: sandbox.mode,
          available: sandbox.available,
          isolated: sandbox.isolated,
          label: sandbox.label,
          detail: sandbox.detail,
        },
      },
      conversations,
      bots,
      groups,
      models,
      memory,
      reminders,
      routines,
      approvals,
      notifications,
      usage,
      channels: host.channels.getStatuses(),
      channelLinks,
      skills: await host.skills.list(),
      skillDrafts,
      goals,
      mcp: host.mcp.getStatuses(),
      policy: host.policy.getConfig(),
      memoryVectors: host.memorySearch.status,
    });
    return;
  }

  if (path === "/api/conversations" && method === "GET") {
    sendJson(res, 200, { conversations: await host.listChats(true) });
    return;
  }

  if (path === "/api/conversations" && method === "POST") {
    const body = await readJson(req);
    const title = textField(body, "title");
    sendJson(res, 201, { conversation: await host.createChat(title) });
    return;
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
      return;
    }

    if (action === "fork" && method === "POST") {
      const body = await readJson(req);
      const at = numberField(body, "at");
      if (at === undefined) throw new HttpError(400, "at (entry id) is required");
      const chat = await host.forkChat(id, at, textField(body, "title"));
      sendJson(res, 201, { conversation: chat });
      return;
    }

    if (action === "forge-skill" && method === "POST") {
      const body = await readJson(req);
      const draft = await host.forgeSkillFromChat(id, {
        title: textField(body, "title"),
        rationale: textField(body, "rationale"),
      });
      sendJson(res, 201, { draft });
      return;
    }

    if (action === "stream" && method === "GET") {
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
        sendEvent(res, "view", {
          mode: fresh.length > 0 && call.value.entries.length > fresh.length ? "append" : fresh.length > 0 ? "append" : "docs",
          entries: fresh,
          conversation: call.value.conversation,
          docs: call.value.docs,
          before: call.value.before,
        });
      });
      return;
    }

    if (action === "messages" && method === "GET") {
      const beforeRaw = url.searchParams.get("before");
      const before = beforeRaw ? Number(beforeRaw) : undefined;
      const limitRaw = url.searchParams.get("limit");
      const limit = limitRaw ? Number(limitRaw) : 60;
      sendJson(res, 200, await host.messages(id, before, limit));
      return;
    }

    if (action === "messages" && method === "POST") {
      const body = await readJson(req);
      const text = textField(body, "text");
      if (!text) throw new HttpError(400, "text is required");
      const requestId = textField(body, "requestId");
      sendJson(res, 202, await host.submit(id, text, requestId));
      return;
    }

    if (action === "ask" && method === "POST") {
      const body = await readJson(req);
      const text = textField(body, "text");
      if (!text) throw new HttpError(400, "text is required");
      const timeout = numberField(body, "timeoutMs");
      sendJson(res, 200, await host.ask(id, text, textField(body, "requestId"), timeout));
      return;
    }

    if (action === "abort" && method === "POST") {
      await host.abort(id);
      sendJson(res, 200, { ok: true });
      return;
    }

    if (action === "compact" && method === "POST") {
      const body = await readJson(req);
      sendJson(res, 202, { taskId: await host.compact(id, textField(body, "instructions")) });
      return;
    }

    if (action === undefined && method === "GET") {
      sendJson(res, 200, await host.messages(id));
      return;
    }

    if (action === undefined && method === "PATCH") {
      const body = await readJson(req);
      const title = textField(body, "title");
      const archived = boolField(body, "archived");
      const modelId = textField(body, "modelId");
      const provider = textField(body, "provider");
      const thinkingLevel = textField(body, "thinkingLevel");
      if (title !== undefined) await host.setChatTitle(id, title);
      if (archived !== undefined) await host.setArchived(id, archived);
      if (modelId !== undefined || provider !== undefined || thinkingLevel !== undefined) {
        await host.configure(id, { modelId, provider, thinkingLevel });
      }
      sendJson(res, 200, { ok: true });
      return;
    }
  }

  const botBindMatch = path.match(/^\/api\/conversations\/([^/]+)\/bot$/);
  if (botBindMatch && method === "PUT") {
    const id = decodeURIComponent(botBindMatch[1] ?? "");
    const body = await readJson(req);
    const botId = textField(body, "botId");
    await host.bindConversationBot(id, botId || undefined);
    sendJson(res, 200, { bot: await host.conversationBot(id) });
    return;
  }
  const groupBindMatch = path.match(/^\/api\/conversations\/([^/]+)\/group$/);
  if (groupBindMatch && method === "PUT") {
    const id = decodeURIComponent(groupBindMatch[1] ?? "");
    const body = await readJson(req);
    const groupId = textField(body, "groupId");
    await host.bindConversationGroup(id, groupId || undefined);
    sendJson(res, 200, { group: await host.conversationGroup(id), bot: await host.conversationBot(id) });
    return;
  }

  if (path === "/api/memory" && method === "GET") {
    const kind = url.searchParams.get("kind") ?? undefined;
    const scope = url.searchParams.get("scope") ?? undefined;
    const query = url.searchParams.get("q") ?? undefined;
    const limitRaw = url.searchParams.get("limit");
    sendJson(
      res,
      200,
      await host.memory({
        query,
        kind: kind as MemoryKind | undefined,
        scope: scope as MemoryScope | undefined,
        limit: limitRaw ? Number(limitRaw) : undefined,
      }),
    );
    return;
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
      supersedes: stringArrayField(body, "supersedes"),
    });
    sendJson(res, 201, { item, fact: { id: item.id, text: item.text, tags: item.tags, createdAt: item.createdAt, updatedAt: item.updatedAt } });
    return;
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
    return;
  }
  if (memoryMatch && method === "DELETE") {
    const removed = await host.deleteMemory(decodeURIComponent(memoryMatch[1] ?? ""));
    if (!removed) throw new HttpError(404, "Unknown memory fact");
    sendJson(res, 200, { ok: true });
    return;
  }
  if (path === "/api/memory/export" && method === "GET") {
    const exported = await host.exportMemory();
    res.writeHead(200, {
      "content-type": "application/json; charset=utf-8",
      "content-disposition": `attachment; filename="nova-memory-${new Date().toISOString().slice(0, 10)}.json"`,
      "cache-control": "no-store",
    });
    res.end(JSON.stringify(exported, null, 2));
    return;
  }
  if (path === "/api/memory/import" && method === "POST") {
    const body = await readJson(req);
    const payload = body.items !== undefined ? body : body.data;
    const result = await host.importMemory(payload);
    sendJson(res, 200, { imported: result.imported, skipped: result.skipped, errors: result.errors, items: result.items });
    return;
  }
  if (path === "/api/search" && method === "GET") {
    const query = (url.searchParams.get("q") ?? "").trim();
    const limitRaw = Number(url.searchParams.get("limit") ?? "40");
    sendJson(res, 200, await host.searchTranscripts(query, Number.isFinite(limitRaw) ? limitRaw : 40));
    return;
  }

  if (path === "/api/reminders" && method === "GET") {
    sendJson(res, 200, await host.reminders());
    return;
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
    return;
  }
  const reminderMatch = path.match(/^\/api\/reminders\/([^/]+)\/cancel$/);
  if (reminderMatch && method === "POST") {
    const cancelled = await host.cancelReminder(decodeURIComponent(reminderMatch[1] ?? ""));
    if (!cancelled) throw new HttpError(404, "Unknown or already cancelled reminder");
    sendJson(res, 200, { ok: true });
    return;
  }

  if (path === "/api/routines" && method === "GET") {
    sendJson(res, 200, await host.routines());
    return;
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
    let parsed: import("./docs.ts").RoutineSchedule;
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
    return;
  }
  const routineMatch = path.match(/^\/api\/routines\/([^/]+)\/cancel$/);
  if (routineMatch && method === "POST") {
    const cancelled = await host.cancelRoutine(decodeURIComponent(routineMatch[1] ?? ""));
    if (!cancelled) throw new HttpError(404, "Unknown or already cancelled routine");
    sendJson(res, 200, { ok: true });
    return;
  }

  if (path === "/api/approvals" && method === "GET") {
    sendJson(res, 200, await host.approvals());
    return;
  }
  const approvalMatch = path.match(/^\/api\/approvals\/([^/]+)\/decision$/);
  if (approvalMatch && method === "POST") {
    const body = await readJson(req);
    const allow = boolField(body, "allow");
    if (allow === undefined) throw new HttpError(400, "allow is required");
    sendJson(res, 200, await host.decideApproval(decodeURIComponent(approvalMatch[1] ?? ""), allow));
    return;
  }

  if (path === "/api/notifications" && method === "GET") {
    sendJson(res, 200, await host.notifications());
    return;
  }
  if (path === "/api/notifications/read" && method === "POST") {
    await host.markNotificationsRead();
    sendJson(res, 200, { ok: true });
    return;
  }

  if (path === "/api/usage" && method === "GET") {
    sendJson(res, 200, await host.usage());
    return;
  }

  if (path === "/api/workspace" && method === "GET") {
    const dir = url.searchParams.get("path") ?? "";
    sendJson(res, 200, await host.listWorkspace(dir));
    return;
  }
  if (path === "/api/workspace/search" && method === "GET") {
    const query = url.searchParams.get("q") ?? "";
    const dir = url.searchParams.get("path") ?? "";
    if (query.trim().length === 0) throw new HttpError(400, "q is required");
    const raw = Number(url.searchParams.get("limit") ?? "50");
    const limit = Number.isFinite(raw) ? Math.min(Math.max(Math.trunc(raw), 1), 100) : 50;
    sendJson(res, 200, await host.searchWorkspaceFiles(query, dir, limit));
    return;
  }
  if (path === "/api/workspace/file" && method === "GET") {
    const file = url.searchParams.get("path") ?? "";
    if (file.trim().length === 0) throw new HttpError(400, "path is required");
    sendJson(res, 200, await host.readWorkspaceFile(file));
    return;
  }
  if (path === "/api/workspace/file" && method === "PUT") {
    const body = await readJson(req);
    const file = textField(body, "path");
    const text = textField(body, "text");
    if (!file) throw new HttpError(400, "path is required");
    if (text === undefined) throw new HttpError(400, "text is required");
    sendJson(res, 200, { file: await host.writeWorkspaceFile(file, text) });
    return;
  }
  if (path === "/api/workspace/move" && method === "POST") {
    const body = await readJson(req);
    const from = textField(body, "from");
    const to = textField(body, "to");
    if (!from || !to) throw new HttpError(400, "from and to are required");
    sendJson(res, 200, await host.renameWorkspaceEntry(from, to));
    return;
  }
  if (path === "/api/workspace/file" && method === "DELETE") {
    const file = url.searchParams.get("path") ?? "";
    const recursive = url.searchParams.get("recursive") === "true";
    if (file.trim().length === 0) throw new HttpError(400, "path is required");
    sendJson(res, 200, await host.deleteWorkspaceEntry(file, recursive));
    return;
  }

  if (path === "/api/skills" && method === "GET") {
    sendJson(res, 200, { skills: await host.skills.list(), errors: host.skills.listErrors() });
    return;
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
    return;
  }
  const skillMatch = path.match(/^\/api\/skills\/([^/]+)$/);
  if (skillMatch && method === "GET") {
    const id = decodeURIComponent(skillMatch[1] ?? "");
    const skill = await host.skills.get(id);
    if (!skill) throw new HttpError(404, "Unknown skill");
    sendJson(res, 200, { skill, body: await host.skills.read(id) });
    return;
  }
  if (skillMatch && method === "DELETE") {
    const id = decodeURIComponent(skillMatch[1] ?? "");
    const removed = await host.skills.remove(id);
    if (!removed) throw new HttpError(404, "Unknown skill");
    host.events.log("skill.deleted", { id });
    sendJson(res, 200, { ok: true });
    return;
  }

  if (path === "/api/mcp" && method === "GET") {
    sendJson(res, 200, { servers: host.mcp.getStatuses() });
    return;
  }
  const mcpConnectMatch = path.match(/^\/api\/mcp\/([^/]+)\/connect$/);
  if (mcpConnectMatch && method === "POST") {
    const name = decodeURIComponent(mcpConnectMatch[1] ?? "");
    await host.mcp.connect(name);
    sendJson(res, 200, { servers: host.mcp.getStatuses() });
    return;
  }
  const mcpToolsMatch = path.match(/^\/api\/mcp\/([^/]+)\/tools$/);
  if (mcpToolsMatch && method === "GET") {
    const name = decodeURIComponent(mcpToolsMatch[1] ?? "");
    sendJson(res, 200, { tools: await host.mcp.listTools(name) });
    return;
  }
  const mcpSignInMatch = path.match(/^\/api\/mcp\/([^/]+)\/sign-in$/);
  if (mcpSignInMatch && method === "POST") {
    const name = decodeURIComponent(mcpSignInMatch[1] ?? "");
    const result = await host.mcp.startSignIn(name);
    host.events.log("mcp.sign_in_started", { name, authorized: result.authorized });
    sendJson(res, 200, result);
    return;
  }
  const mcpSignInCompleteMatch = path.match(/^\/api\/mcp\/([^/]+)\/sign-in\/complete$/);
  if (mcpSignInCompleteMatch && method === "POST") {
    const name = decodeURIComponent(mcpSignInCompleteMatch[1] ?? "");
    const body = await readJson(req);
    const redirectUrl = typeof body.redirectUrl === "string" ? body.redirectUrl.trim() : "";
    if (redirectUrl === "") throw new HttpError(400, "redirectUrl is required");
    await host.mcp.completeSignIn(name, redirectUrl);
    host.events.log("mcp.signed_in", { name });
    sendJson(res, 200, { servers: host.mcp.getStatuses() });
    return;
  }
  const mcpSignOutMatch = path.match(/^\/api\/mcp\/([^/]+)\/sign-out$/);
  if (mcpSignOutMatch && method === "POST") {
    const name = decodeURIComponent(mcpSignOutMatch[1] ?? "");
    await host.mcp.signOut(name);
    host.events.log("mcp.signed_out", { name });
    sendJson(res, 200, { servers: host.mcp.getStatuses() });
    return;
  }

  if (path === "/api/policy" && method === "GET") {
    sendJson(res, 200, { policy: host.policy.getConfig() });
    return;
  }
  if (path === "/api/bots" && method === "GET") {
    sendJson(res, 200, { bots: await host.bots() });
    return;
  }
  if (path === "/api/bots" && method === "POST") {
    const body = await readJson(req);
    sendJson(res, 201, { bot: await host.createBot(body) });
    return;
  }
  const botMatch = path.match(/^\/api\/bots\/([^/]+)$/);
  if (botMatch) {
    const id = decodeURIComponent(botMatch[1] ?? "");
    if (method === "PUT") {
      const body = await readJson(req);
      sendJson(res, 200, { bot: await host.updateBot(id, body) });
      return;
    }
    if (method === "DELETE") {
      await host.deleteBot(id);
      sendJson(res, 200, { ok: true });
      return;
    }
  }
  if (path === "/api/groups" && method === "GET") {
    sendJson(res, 200, { groups: await host.groups() });
    return;
  }
  if (path === "/api/groups" && method === "POST") {
    const body = await readJson(req);
    sendJson(res, 201, { group: await host.createGroup(body) });
    return;
  }
  const groupMatch = path.match(/^\/api\/groups\/([^/]+)$/);
  if (groupMatch) {
    const id = decodeURIComponent(groupMatch[1] ?? "");
    if (method === "PUT") {
      const body = await readJson(req);
      sendJson(res, 200, { group: await host.updateGroup(id, body) });
      return;
    }
    if (method === "DELETE") {
      await host.deleteGroup(id);
      sendJson(res, 200, { ok: true });
      return;
    }
  }
  if (path === "/api/persona" && method === "GET") {
    sendJson(res, 200, {
      persona: host.persona,
      // Instance defaults, so the UI can show what "empty" falls back to.
      defaults: { displayName: config.displayName, instructions: config.persona ?? null },
    });
    return;
  }
  if (path === "/api/persona" && method === "PUT") {
    const body = await readJson(req);
    const saved = await host.updatePersona(body);
    sendJson(res, 200, { persona: host.persona, saved });
    return;
  }
  if (path === "/api/policy" && method === "PUT") {
    const body = await readJson(req);
    const policy = objectField(body, "policy") ?? body;
    try {
      await host.policy.save(policy as import("./policy/engine.ts").PolicyConfig);
    } catch (error) {
      const { PolicyConfigError } = await import("./policy/engine.ts");
      if (error instanceof PolicyConfigError) throw new HttpError(400, error.message);
      throw error;
    }
    host.events.log("policy.updated");
    sendJson(res, 200, { policy: host.policy.getConfig() });
    return;
  }

  if (path === "/api/sandbox" && method === "GET") {
    sendJson(res, 200, { sandbox: host.sandbox.status() });
    return;
  }

  if (path === "/api/sandbox/probe" && method === "POST") {
    const result = await host.sandbox.probe();
    sendJson(res, result.ok ? 200 : 502, result);
    return;
  }

  if (path === "/api/goals" && method === "GET") {
    sendJson(res, 200, await host.goals());
    return;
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
      const { GoalError } = await import("./goals/service.ts");
      if (error instanceof GoalError) throw new HttpError(400, error.message);
      throw error;
    }
    return;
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
        return;
      }
      if (action === "criterion" && method === "POST") {
        const body = await readJson(req);
        const criterionId = textField(body, "criterionId");
        const done = boolField(body, "done");
        if (!criterionId || done === undefined) throw new HttpError(400, "criterionId and done are required");
        sendJson(res, 200, { goal: await host.toggleGoalCriterion(id, criterionId, done) });
        return;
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
        return;
      }
      if (action === "status" && method === "POST") {
        const body = await readJson(req);
        const status = textField(body, "status");
        if (!status) throw new HttpError(400, "status is required");
        sendJson(res, 200, {
          goal: await host.setGoalStatus(id, status as import("./goals/types.ts").GoalStatus, textField(body, "note")),
        });
        return;
      }
    } catch (error) {
      const { GoalError } = await import("./goals/service.ts");
      if (error instanceof GoalError) throw new HttpError(400, error.message);
      throw error;
    }
  }

  if (path === "/api/skill-drafts" && method === "GET") {
    sendJson(res, 200, { drafts: await host.skillDrafts() });
    return;
  }
  const draftMatch = path.match(/^\/api\/skill-drafts\/([^/]+)(?:\/(approve|discard))?$/);
  if (draftMatch) {
    const id = decodeURIComponent(draftMatch[1] ?? "");
    const action = draftMatch[2];
    if (action === "approve" && method === "POST") {
      sendJson(res, 200, { draft: await host.approveSkillDraft(id) });
      return;
    }
    if (action === "discard" && method === "POST") {
      sendJson(res, 200, { draft: await host.discardSkillDraft(id) });
      return;
    }
    if (action === undefined && method === "DELETE") {
      const removed = await host.forge.remove(id);
      if (!removed) throw new HttpError(404, "Unknown draft");
      sendJson(res, 200, { ok: true });
      return;
    }
  }

  if (path === "/api/events/log" && method === "GET") {
    const limit = Number(url.searchParams.get("limit") ?? "200");
    sendJson(res, 200, { events: await host.events.readRecent(Number.isFinite(limit) ? limit : 200), path: host.events.path });
    return;
  }

  if (path === "/api/channels" && method === "GET") {
    sendJson(res, 200, { channels: host.channels.getStatuses(), links: await host.channelLinks() });
    return;
  }
  const channelMatch = path.match(/^\/api\/channels\/([^/]+)$/);
  if (channelMatch && method === "PUT") {
    const body = await readJson(req);
    const id = decodeURIComponent(channelMatch[1] ?? "") as ChannelId;
    const status = await host.channels.updateChannel(id, body);
    host.events.log("channel.updated", { channel: id, enabled: status.enabled });
    sendJson(res, 200, { channel: status });
    return;
  }
  const channelActionMatch = path.match(/^\/api\/channels\/([^/]+)\/(start|stop|qr|test|probe)$/);
  if (channelActionMatch) {
    const id = decodeURIComponent(channelActionMatch[1] ?? "") as ChannelId;
    const action = channelActionMatch[2];
    if (action === "probe" && method === "POST") {
      const body = await readJson(req);
      const probe = await host.channels.probeChannel(id, body);
      sendJson(res, 200, { probe });
      return;
    }
    if (action === "start" && method === "POST") {
      sendJson(res, 200, { channel: await host.channels.startChannel(id) });
      return;
    }
    if (action === "stop" && method === "POST") {
      sendJson(res, 200, { channel: await host.channels.stopChannel(id) });
      return;
    }
    if (action === "qr" && method === "GET") {
      sendJson(res, 200, { qr: await host.channels.getQr(id) });
      return;
    }
    if (action === "test" && method === "POST") {
      const body = await readJson(req);
      const chatId = textField(body, "chatId");
      const text = textField(body, "text") ?? "nova channel test";
      if (!chatId) throw new HttpError(400, "chatId is required");
      await host.channels.sendTest(id, { chatId }, text);
      sendJson(res, 200, { ok: true });
      return;
    }
  }

  if (path === "/api/events" && method === "GET") {
    const cancel = withCancel(BACKGROUND_CONTEXT);
    sseStart(res);
    let closed = false;
    const heartbeat = setInterval(() => {
      if (!res.writableEnded) res.write(": ping\n\n");
    }, 20_000);
    const detachers: Array<() => void> = [];
    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      cancel.cancel("client disconnected");
      for (const detach of detachers) detach();
    };
    res.on("close", cleanup);
    res.on("error", cleanup);

    const attach = async <T extends JsonObject>(
      kind: string,
      start: (observer: Observer<T>) => Promise<Observation<T> | undefined>,
    ) => {
      const observer: Observer<T> = {
        advance(call) {
          if (closed || call.kind !== "value") return;
          sendEvent(res, "doc", { kind, value: call.value });
        },
        end() {
          sendEvent(res, "end", { kind });
        },
      };
      const observation = await start(observer);
      if (observation) {
        sendEvent(res, "doc", { kind, value: observation.value });
        detachers.push(observation.detach);
      }
    };

    await attach<ChatsState>(ChatsDoc.definition.kind, (observer) =>
      host.harness.observeDoc(ChatsDoc, observer, cancel.context),
    );
    await attach<RemindersState>(RemindersDoc.definition.kind, (observer) =>
      host.harness.observeDoc(RemindersDoc, observer, cancel.context),
    );
    await attach<NotificationsState>(NotificationsDoc.definition.kind, (observer) =>
      host.harness.observeDoc(NotificationsDoc, observer, cancel.context),
    );
    await attach<RoutinesState>(RoutinesDoc.definition.kind, (observer) =>
      host.harness.observeDoc(RoutinesDoc, observer, cancel.context),
    );
    await attach<ApprovalsState>(ApprovalsDoc.definition.kind, (observer) =>
      host.harness.observeDoc(ApprovalsDoc, observer, cancel.context),
    );
    await attach<MemoryState>(MemoryDoc.definition.kind, (observer) =>
      host.harness.observeDoc(MemoryDoc, observer, cancel.context),
    );
    await attach<GoalsState>(GoalsDoc.definition.kind, (observer) =>
      host.harness.observeDoc(GoalsDoc, observer, cancel.context),
    );
    return;
  }

  throw new HttpError(404, "Unknown API route");
}

export type NovaServer = {
  registry: HostRegistry;
  scheduler: ShardScheduler;
  auth: AuthService;
  server: import("node:http").Server;
};

/**
 * Boots the multi-account server.
 *
 * There is no global host any more: every request resolves a session to an
 * account, and that account's `AgentHost` is opened from its own shard. The
 * only shared state is `auth.sqlite`, which holds identity and nothing else.
 */
export async function startServer(config: NovaConfig): Promise<NovaServer> {
  const store = AuthStore.open(config.dataDir);
  const registry = new HostRegistry(config);
  const auth = new AuthService({ store, registry, config });
  const authContext: AuthContext = { service: auth, trustProxy: config.trustProxy };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? `${config.host}:${config.port}`}`);
    try {
      if (req.method === "GET" && !url.pathname.startsWith("/api/") && serveStatic(req, res, url.pathname)) return;

      if (url.pathname.startsWith("/api/")) {
        const cookies = parseCookies(req.headers.cookie);
        const principal = auth.authenticate(cookies.get(SESSION_COOKIE));

        if (await handleAuthRoutes(authContext, principal, req, res, url)) return;

        if (url.pathname === "/api/health" && req.method === "GET") {
          sendJson(res, 200, { ok: true, name: "nova", accounts: store.countUsers(), openHosts: registry.size() });
          return;
        }

        if (!principal) {
          sendJson(res, 401, { error: "not signed in" });
          return;
        }

        const mutating = req.method !== undefined && !["GET", "HEAD", "OPTIONS"].includes(req.method);
        if (mutating) {
          const csrfHeader = req.headers[CSRF_HEADER];
          const headerValue = Array.isArray(csrfHeader) ? csrfHeader[0] : csrfHeader;
          if (!auth.checkCsrf(principal, cookies.get(CSRF_COOKIE), headerValue)) {
            sendJson(res, 403, { error: "missing or invalid CSRF token" });
            return;
          }
        }

        const host = await registry.acquire(principal.user.id);
        await handleApi(host, registry.configFor(principal.user.id), req, res, url);
        return;
      }

      sendJson(res, 404, { error: "Not found" });
    } catch (error) {
      if (res.headersSent) {
        res.end();
        return;
      }
      if (error instanceof AuthError) {
        const mapped = authErrorToHttp(error);
        sendJson(res, mapped.status, { error: mapped.message });
      } else if (error instanceof NotFoundError) {
        sendJson(res, 404, { error: error.message });
      } else if (error instanceof WorkspaceNotFoundError) {
        sendJson(res, 404, { error: error.message });
      } else if (error instanceof WorkspacePathError) {
        // A traversal attempt is a bad request, not a server fault, and its
        // message is already safe to show.
        sendJson(res, 400, { error: error.message });
      } else if (error instanceof HttpError) {
        sendJson(res, error.status, { error: error.message });
      } else if (error instanceof ModelNotConfiguredError) {
        // A fresh install with no key is a setup state, not a bug: answer 503
        // and tell the client to open the model setup panel.
        sendJson(res, 503, { error: error.message, code: "model_not_configured" });
      } else {
        console.error("[nova] request failed", error);
        sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) });
      }
    }
  });

  server.requestTimeout = 0;
  server.headersTimeout = 60_000;
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(config.port, config.host, () => {
      server.off("error", rejectListen);
      resolveListen();
    });
  });

  console.log(`[nova] listening on http://${config.host}:${config.port}`);
  console.log(`[nova] accounts ${store.countUsers()} · open shards ${registry.size()}`);
  console.log(`[nova] identity ${store.path}`);
  console.log(`[nova] shards ${join(config.dataDir, "users")}`);

  // Reminders and routines live in shards that are usually closed. The
  // scheduler wakes a shard when its persisted sleep comes due.
  const scheduler = new ShardScheduler(config, registry, { intervalMs: config.schedulerIntervalMs });
  scheduler.start();

  return { registry, scheduler, auth, server };
}

if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, "/")}` || process.argv[1]?.endsWith("server.ts")) {
  const config = loadConfig();
  const { registry, scheduler, auth, server } = await startServer(config);
  let closing = false;
  const shutdown = async (signal: string) => {
    if (closing) return;
    closing = true;
    console.log(`[nova] ${signal}, shutting down`);
    await scheduler.stop();
    server.closeAllConnections?.();
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    await registry.closeAll();
    auth.store.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}
