import { sendJson } from "../http.ts";
import type { RouteHandler, RouteRequest, RouteDeps } from "./types.ts";

/**
 * Process and storage identity for the account's shard.
 *
 * The multi-account server also answers a public `/api/health` before auth in
 * `server.ts`; this one is the account-scoped view the client shows in
 * Settings, so the two intentionally differ.
 */
export const handleHealth: RouteHandler = async (request: RouteRequest, deps: RouteDeps) => {
  const { host, config } = deps;
  const { res, method, path } = request;
  if (method !== "GET" || path !== "/api/health") return false;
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
  return true;
};

/**
 * One snapshot the web client renders before it opens any stream.
 *
 * Every field is a projection of committed state, so a refresh and a fresh
 * SSE attach agree. A field added here also needs a type in `api/types.ts`.
 */
export const handleBootstrap: RouteHandler = async (request: RouteRequest, deps: RouteDeps) => {
  const { host, config } = deps;
  const { res, method, path } = request;
  if (method !== "GET" || path !== "/api/bootstrap") return false;
  const [conversations, models, memory, reminders, routines, approvals, notifications, usage, channelLinks, goals, skillDrafts, bots, groups, inbox, handoffs, feedback] = await Promise.all([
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
    host.inbox(),
    host.handoffs.list(),
    host.feedbackItems(5_000),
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
    handoffs,
    inbox,
    feedback,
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
    permissionMode: host.policy.getPermissionMode(),
    memoryVectors: host.memorySearch.status,
  });
  return true;
};