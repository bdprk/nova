import WebSocket from "ws";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ChannelAdapter, ChannelRuntimeStatus, ChannelTarget, InboundHandler } from "./types.ts";
import { configBoolean, errorMessage, requiredString } from "./util.ts";

type QQAdapterState = {
  status: ChannelRuntimeStatus;
  error?: string;
};

type QQToken = {
  token: string;
  expiresAt: number;
};

type QQMessage = {
  id?: string;
  content?: string;
  timestamp?: string | number;
  group_openid?: string;
  author?: { user_openid?: string; member_openid?: string };
};

type QQPayload = {
  op: number;
  d?: unknown;
  s?: number;
  t?: string;
};

type ChatReplyContext = {
  messageId: string;
  sequence: number;
  /** Passive replies are only accepted for five minutes after the inbound message. */
  expiresAt: number;
};

const PASSIVE_REPLY_WINDOW_MS = 5 * 60_000;
const MAX_REPLY_CONTEXTS = 200;

export function createQQAdapter(config: Record<string, unknown>, dataDir: string): ChannelAdapter {
  const appId = requiredString(config, "appId", "App ID");
  const clientSecret = requiredString(config, "clientSecret", "Client secret");
  const sandbox = configBoolean(config, "sandbox", false);
  const apiBase = sandbox ? "https://sandbox.api.sgroup.qq.com" : "https://api.sgroup.qq.com";
  let handler: InboundHandler | undefined;
  let state: QQAdapterState = { status: "stopped" };
  let stopped = false;
  let socket: WebSocket | undefined;
  let heartbeatTimer: NodeJS.Timeout | undefined;
  let reconnectTimer: NodeJS.Timeout | undefined;
  let reconnectAttempt = 0;
  let sequence: number | undefined;
  let sessionId: string | undefined;
  let tokenCache: QQToken | undefined;
  const replyContexts = new Map<string, ChatReplyContext>();
  const contextPath = join(dataDir, "channels", "qq-reply-contexts.json");

  // QQ's passive-reply window survives a process restart, so the context has to
  // as well; otherwise every restart silently loses the ability to answer a
  // conversation the user already opened.
  function loadContexts(): void {
    try {
      const parsed = JSON.parse(readFileSync(contextPath, "utf8")) as Record<string, ChatReplyContext>;
      const now = Date.now();
      for (const [chatId, context] of Object.entries(parsed)) {
        if (context && typeof context.messageId === "string" && context.expiresAt > now) {
          replyContexts.set(chatId, { messageId: context.messageId, sequence: Number(context.sequence) || 0, expiresAt: context.expiresAt });
        }
      }
    } catch {
      // Missing or corrupt file just means no pending replies.
    }
  }

  function saveContexts(): void {
    try {
      mkdirSync(join(dataDir, "channels"), { recursive: true });
      writeFileSync(contextPath, JSON.stringify(Object.fromEntries(replyContexts)), { mode: 0o600 });
    } catch {
      // Losing the cache is recoverable: the user's next message recreates it.
    }
  }

  function pruneContexts(): void {
    const now = Date.now();
    for (const [chatId, context] of replyContexts) {
      if (context.expiresAt <= now) replyContexts.delete(chatId);
    }
    while (replyContexts.size > MAX_REPLY_CONTEXTS) {
      const oldest = replyContexts.keys().next().value;
      if (oldest === undefined) break;
      replyContexts.delete(oldest);
    }
  }

  loadContexts();

  async function accessToken(): Promise<string> {
    if (tokenCache && tokenCache.expiresAt > Date.now() + 30_000) return tokenCache.token;
    const response = await fetch("https://bots.qq.com/app/getAppAccessToken", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ appId, clientSecret }),
    });
    const data = (await response.json()) as {
      access_token?: string;
      expires_in?: number | string;
      message?: string;
      code?: number;
    };
    if (!response.ok || !data.access_token) {
      throw new Error(`QQ token request failed: ${data.message ?? response.statusText}`);
    }
    const expiresIn = Number(data.expires_in ?? 7_200);
    tokenCache = {
      token: data.access_token,
      expiresAt: Date.now() + (Number.isFinite(expiresIn) ? Math.max(60, expiresIn) : 7_200) * 1_000,
    };
    return data.access_token;
  }

  async function gatewayUrl(): Promise<string> {
    const token = await accessToken();
    const response = await fetch(`${apiBase}/gateway`, {
      headers: { authorization: `QQBot ${token}` },
    });
    const data = (await response.json()) as { url?: string; message?: string };
    if (!response.ok || !data.url) throw new Error(`QQ gateway request failed: ${data.message ?? response.statusText}`);
    return data.url;
  }

  function clearHeartbeat(): void {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    heartbeatTimer = undefined;
  }

  function startHeartbeat(intervalMs: number): void {
    clearHeartbeat();
    heartbeatTimer = setInterval(() => {
      if (socket?.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ op: 1, d: sequence ?? null }));
      }
    }, Math.max(5_000, intervalMs));
  }

  function dispatchMessage(event: string, payload: QQMessage): void {
    const isGroup = event === "GROUP_AT_MESSAGE_CREATE";
    const senderId = isGroup ? payload.author?.member_openid : payload.author?.user_openid;
    const conversationId = isGroup ? payload.group_openid : senderId;
    if (!payload.id || !senderId || !conversationId) return;
    const chatId = isGroup ? `group:${conversationId}` : `c2c:${conversationId}`;
    const text = (payload.content ?? "").replace(/^<@!?[^>]+>\s*/, "").trim();
    if (!text) return;
    replyContexts.set(chatId, {
      messageId: payload.id,
      sequence: 0,
      expiresAt: Date.now() + PASSIVE_REPLY_WINDOW_MS,
    });
    pruneContexts();
    saveContexts();
    const timestamp =
      typeof payload.timestamp === "number"
        ? payload.timestamp
        : payload.timestamp
          ? Date.parse(payload.timestamp)
          : Date.now();
    void handler?.({
      channel: "qq",
      messageId: payload.id,
      chatId,
      chatType: isGroup ? "group" : "direct",
      senderId,
      text,
      timestamp: Number.isFinite(timestamp) ? timestamp : Date.now(),
    }).catch(() => undefined);
  }

  function handlePayload(payload: QQPayload): void {
    if (payload.s !== undefined) sequence = payload.s;
    if (payload.op === 10) {
      const hello = payload.d as { heartbeat_interval?: number } | undefined;
      startHeartbeat(hello?.heartbeat_interval ?? 30_000);
      void accessToken()
        .then((token) => {
          socket?.send(
            JSON.stringify(
              sessionId
                ? {
                    op: 6,
                    d: { token: `QQBot ${token}`, session_id: sessionId, seq: sequence ?? 0 },
                  }
                : {
                    op: 2,
                    d: {
                      token: `QQBot ${token}`,
                      intents: 1 << 25,
                      shard: [0, 1],
                      properties: { $os: "windows", $browser: "aedot", $device: "aedot" },
                    },
                  },
            ),
          );
        })
        .catch((error) => {
          state = { status: "error", error: errorMessage(error) };
        });
      return;
    }
    if (payload.op === 0 && payload.t && payload.d) {
      if (payload.t === "READY") {
        const ready = payload.d as { session_id?: string };
        sessionId = ready.session_id;
        state = { status: "connected" };
      }
      if (payload.t === "C2C_MESSAGE_CREATE" || payload.t === "GROUP_AT_MESSAGE_CREATE") {
        dispatchMessage(payload.t, payload.d as QQMessage);
      }
      return;
    }
    if (payload.op === 9 && payload.d !== true) {
      sessionId = undefined;
      sequence = undefined;
      socket?.close();
      return;
    }
    if (payload.op === 7 || payload.op === 9) {
      socket?.close();
    }
  }

  function scheduleReconnect(reason?: string): void {
    if (stopped || reconnectTimer) return;
    const delay = Math.min(30_000, 1_000 * 2 ** Math.min(reconnectAttempt, 5));
    reconnectAttempt += 1;
    state = { status: "starting", ...(reason ? { error: reason } : {}) };
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined;
      void connect().catch((error) => {
        scheduleReconnect(errorMessage(error));
      });
    }, delay);
  }

  async function connect(): Promise<void> {
    if (stopped) return;
    if (state.status !== "starting") state = { status: "starting" };
    const url = await gatewayUrl();
    const token = await accessToken();
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(url, {
        headers: {
          authorization: `QQBot ${token}`,
          "user-agent": "aedot/1.0.0",
        },
      });
      socket = ws;
      let opened = false;
      const timer = setTimeout(() => {
        if (!opened) {
          ws.terminate();
          reject(new Error("QQ gateway connection timed out"));
        }
      }, 30_000);
      ws.on("open", () => {
        opened = true;
        clearTimeout(timer);
        reconnectAttempt = 0;
        state = { status: "connected" };
        resolve();
      });
      ws.on("message", (data) => {
        try {
          handlePayload(JSON.parse(data.toString()) as QQPayload);
        } catch {
          // Ignore malformed gateway frames.
        }
      });
      ws.on("error", (error) => {
        state = { status: "error", error: errorMessage(error) };
        if (!opened) {
          clearTimeout(timer);
          reject(error);
        }
      });
      ws.on("close", () => {
        clearHeartbeat();
        if (socket === ws) socket = undefined;
        if (!stopped) scheduleReconnect();
      });
    });
  }

  async function sendMessage(target: ChannelTarget, text: string): Promise<void> {
    const token = await accessToken();
    const context = replyContexts.get(target.chatId);
    if (!context) throw new Error("QQ cannot reply before receiving a message in this chat");
    if (context.expiresAt <= Date.now()) {
      replyContexts.delete(target.chatId);
      saveContexts();
      throw new Error("QQ passive reply window expired; wait for the user to send a new message");
    }
    const isGroup = target.chatId.startsWith("group:");
    const openId = target.chatId.slice(isGroup ? "group:".length : "c2c:".length);
    if (!openId) throw new Error("QQ chat target is invalid");
    context.sequence += 1;
    saveContexts();
    const path = isGroup
      ? `${apiBase}/v2/groups/${encodeURIComponent(openId)}/messages`
      : `${apiBase}/v2/users/${encodeURIComponent(openId)}/messages`;
    const response = await fetch(path, {
      method: "POST",
      headers: {
        authorization: `QQBot ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        content: text,
        msg_type: 0,
        msg_id: context.messageId,
        msg_seq: context.sequence,
      }),
    });
    if (!response.ok) {
      const detail = await response.text();
      throw new Error(`QQ send failed (${response.status}): ${detail.slice(0, 200)}`);
    }
  }

  return {
    id: "qq",
    label: "QQ",

    async start(): Promise<void> {
      if (state.status === "connected" || state.status === "starting") return;
      stopped = false;
      state = { status: "starting" };
      await connect();
    },

    async stop(): Promise<void> {
      stopped = true;
      clearHeartbeat();
      if (reconnectTimer) clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
      const active = socket;
      socket = undefined;
      if (active) {
        active.removeAllListeners();
        active.close();
      }
      state = { status: "stopped" };
    },

    sendText: sendMessage,

    onMessage(next: InboundHandler): void {
      handler = next;
    },

    status(): { status: ChannelRuntimeStatus; error?: string } {
      return { ...state };
    },
  };
}
