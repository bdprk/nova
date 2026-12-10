import { HttpError, readJson, sendJson, textField } from "../http.ts";
import type { RouteHandler, RouteRequest, RouteDeps } from "./types.ts";

/** Named assistants and the groups that route between them. */
export const handleBots: RouteHandler = async (request: RouteRequest, deps: RouteDeps) => {
  const { host } = deps;
  const { req, res, method, path } = request;

  if (path === "/api/bots" && method === "GET") {
    sendJson(res, 200, { bots: await host.bots() });
    return true;
  }
  if (path === "/api/bots" && method === "POST") {
    const body = await readJson(req);
    sendJson(res, 201, { bot: await host.createBot(body) });
    return true;
  }
  const botComputerMatch = path.match(/^\/api\/bots\/([^/]+)\/computer$/);
  if (botComputerMatch && method === "GET") {
    const id = decodeURIComponent(botComputerMatch[1] ?? "");
    sendJson(res, 200, { computer: host.botComputerStatus(id) });
    return true;
  }
  const botMatch = path.match(/^\/api\/bots\/([^/]+)$/);
  if (botMatch) {
    const id = decodeURIComponent(botMatch[1] ?? "");
    if (method === "PUT") {
      const body = await readJson(req);
      sendJson(res, 200, { bot: await host.updateBot(id, body) });
      return true;
    }
    if (method === "DELETE") {
      await host.deleteBot(id);
      sendJson(res, 200, { ok: true });
      return true;
    }
  }

  if (path === "/api/groups" && method === "GET") {
    sendJson(res, 200, { groups: await host.groups() });
    return true;
  }
  if (path === "/api/groups" && method === "POST") {
    const body = await readJson(req);
    sendJson(res, 201, { group: await host.createGroup(body) });
    return true;
  }
  const groupMatch = path.match(/^\/api\/groups\/([^/]+)$/);
  if (groupMatch) {
    const id = decodeURIComponent(groupMatch[1] ?? "");
    if (method === "PUT") {
      const body = await readJson(req);
      sendJson(res, 200, { group: await host.updateGroup(id, body) });
      return true;
    }
    if (method === "DELETE") {
      await host.deleteGroup(id);
      sendJson(res, 200, { ok: true });
      return true;
    }
  }

  return false;
};

/** IM channel status, configuration, start/stop, QR onboarding and test send. */
export const handleChannels: RouteHandler = async (request: RouteRequest, deps: RouteDeps) => {
  const { host } = deps;
  const { req, res, method, path } = request;

  if (path === "/api/channels" && method === "GET") {
    sendJson(res, 200, { channels: host.channels.getStatuses(), links: await host.channelLinks() });
    return true;
  }

  const channelMatch = path.match(/^\/api\/channels\/([^/]+)$/);
  if (channelMatch && method === "PUT") {
    const body = await readJson(req);
    const id = decodeURIComponent(channelMatch[1] ?? "") as import("../channels/types.ts").ChannelId;
    const status = await host.channels.updateChannel(id, body);
    host.events.log("channel.updated", { channel: id, enabled: status.enabled });
    sendJson(res, 200, { channel: status });
    return true;
  }

  const channelActionMatch = path.match(/^\/api\/channels\/([^/]+)\/(start|stop|qr|test|probe)$/);
  if (channelActionMatch) {
    const id = decodeURIComponent(channelActionMatch[1] ?? "") as import("../channels/types.ts").ChannelId;
    const action = channelActionMatch[2];
    if (action === "probe" && method === "POST") {
      const body = await readJson(req);
      const probe = await host.channels.probeChannel(id, body);
      sendJson(res, 200, { probe });
      return true;
    }
    if (action === "start" && method === "POST") {
      sendJson(res, 200, { channel: await host.channels.startChannel(id) });
      return true;
    }
    if (action === "stop" && method === "POST") {
      sendJson(res, 200, { channel: await host.channels.stopChannel(id) });
      return true;
    }
    if (action === "qr" && method === "GET") {
      sendJson(res, 200, { qr: await host.channels.getQr(id) });
      return true;
    }
    if (action === "test" && method === "POST") {
      const body = await readJson(req);
      const chatId = textField(body, "chatId");
      const text = textField(body, "text") ?? "nova channel test";
      if (!chatId) throw new HttpError(400, "chatId is required");
      await host.channels.sendTest(id, { chatId }, text);
      sendJson(res, 200, { ok: true });
      return true;
    }
  }

  return false;
};