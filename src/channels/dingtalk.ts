import { DWClient, TOPIC_ROBOT } from "dingtalk-stream";
import type { ChannelAdapter, ChannelRuntimeStatus, ChannelTarget, InboundHandler } from "./types.ts";
import { errorMessage, requiredString } from "./util.ts";

type DingTalkAdapterState = {
  status: ChannelRuntimeStatus;
  error?: string;
};

type DingTalkRobotMessage = {
  conversationId?: string;
  conversationType?: string;
  senderId?: string;
  senderStaffId?: string;
  senderNick?: string;
  msgId?: string;
  createAt?: number;
  msgtype?: string;
  text?: { content?: string };
  sessionWebhook?: string;
  sessionWebhookExpiredTime?: number;
};

type ChatContext = {
  sessionWebhook?: string;
  sessionWebhookExpiry?: number;
  senderStaffId?: string;
};

type TokenCache = {
  token: string;
  expiresAt: number;
};

type DingTalkStreamMessage = {
  headers: { messageId: string };
  data: string;
};

export function createDingTalkAdapter(config: Record<string, unknown>, _dataDir: string): ChannelAdapter {
  const clientId = requiredString(config, "clientId", "Client ID");
  const clientSecret = requiredString(config, "clientSecret", "Client secret");
  const robotCode = typeof config.robotCode === "string" && config.robotCode.trim() ? config.robotCode.trim() : clientId;
  let handler: InboundHandler | undefined;
  let state: DingTalkAdapterState = { status: "stopped" };
  let client: DWClient | undefined;
  let tokenCache: TokenCache | undefined;
  const chatContexts = new Map<string, ChatContext>();

  async function accessToken(): Promise<string> {
    if (tokenCache && tokenCache.expiresAt > Date.now() + 30_000) return tokenCache.token;
    // The v1.0 robot endpoints expect a token from the v1.0 OAuth2 exchange.
    // The legacy oapi gettoken response is not interchangeable with it, so the
    // legacy call is only a fallback for older tenant configurations.
    const modern = await fetch("https://api.dingtalk.com/v1.0/oauth2/accessToken", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ appKey: clientId, appSecret: clientSecret }),
    }).catch(() => undefined);
    if (modern?.ok) {
      const data = (await modern.json()) as { accessToken?: string; expireIn?: number };
      if (data.accessToken) {
        tokenCache = {
          token: data.accessToken,
          expiresAt: Date.now() + Math.max(60, data.expireIn ?? 7_200) * 1_000,
        };
        return data.accessToken;
      }
    }
    const url = `https://oapi.dingtalk.com/gettoken?appkey=${encodeURIComponent(clientId)}&appsecret=${encodeURIComponent(clientSecret)}`;
    const response = await fetch(url);
    const data = (await response.json()) as {
      errcode?: number;
      errmsg?: string;
      access_token?: string;
      expires_in?: number;
    };
    if (!response.ok || (data.errcode !== undefined && data.errcode !== 0) || !data.access_token) {
      throw new Error(`DingTalk token request failed: ${data.errmsg ?? response.statusText}`);
    }
    tokenCache = {
      token: data.access_token,
      expiresAt: Date.now() + Math.max(60, data.expires_in ?? 7_200) * 1_000,
    };
    return data.access_token;
  }

  async function postJson(url: string, body: unknown, token: string): Promise<void> {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-acs-dingtalk-access-token": token,
      },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    let data: { errcode?: number; errmsg?: string; code?: number; message?: string } = {};
    try {
      data = JSON.parse(text) as typeof data;
    } catch {
      // Some webhook variants return an empty success response.
    }
    if (!response.ok || (data.errcode !== undefined && data.errcode !== 0) || (data.code !== undefined && data.code !== 0)) {
      throw new Error(`DingTalk send failed: ${data.errmsg ?? data.message ?? response.statusText}`);
    }
  }

  async function processMessage(raw: DingTalkStreamMessage): Promise<void> {
    const data = JSON.parse(raw.data) as DingTalkRobotMessage;
    if (data.msgtype && data.msgtype !== "text") return;
    const text = data.text?.content?.trim();
    if (!text || !data.msgId) return;
    const isGroup = data.conversationType === "2";
    const directId = data.senderStaffId || data.senderId;
    if (!isGroup && !directId) return;
    const chatId = isGroup ? `group:${data.conversationId ?? "unknown"}` : `c2c:${directId}`;
    chatContexts.set(chatId, {
      ...(data.sessionWebhook ? { sessionWebhook: data.sessionWebhook } : {}),
      ...(data.sessionWebhookExpiredTime ? { sessionWebhookExpiry: data.sessionWebhookExpiredTime } : {}),
      ...(data.senderStaffId ? { senderStaffId: data.senderStaffId } : {}),
    });
    // Webhooks expire and chat ids are unbounded in principle; cap the map so a
    // long-running bot cannot leak memory one conversation at a time.
    if (chatContexts.size > 500) {
      const oldest = chatContexts.keys().next().value;
      if (oldest !== undefined) chatContexts.delete(oldest);
    }
    await handler?.({
      channel: "dingtalk",
      messageId: data.msgId,
      chatId,
      chatType: isGroup ? "group" : "direct",
      senderId: data.senderStaffId ?? data.senderId ?? "unknown",
      senderName: data.senderNick,
      text,
      timestamp: data.createAt ?? Date.now(),
    });
  }

  return {
    id: "dingtalk",
    label: "DingTalk",

    async start(): Promise<void> {
      if (state.status === "connected" || state.status === "starting") return;
      state = { status: "starting" };
      const instance = new DWClient({
        clientId,
        clientSecret,
        keepAlive: true,
      });
      client = instance;
      instance.on("error", (error: unknown) => {
        state = { status: "error", error: errorMessage(error) };
      });
      instance.registerCallbackListener(TOPIC_ROBOT, (message) => {
        instance.socketCallBackResponse(message.headers.messageId, { success: true });
        void processMessage(message).catch(() => undefined);
      });
      try {
        await instance.connect();
        state = { status: "connected" };
      } catch (error) {
        state = { status: "error", error: errorMessage(error) };
        throw error;
      }
    },

    async stop(): Promise<void> {
      const active = client;
      client = undefined;
      if (active) active.disconnect();
      state = { status: "stopped" };
    },

    async sendText(target: ChannelTarget, text: string): Promise<void> {
      const context = chatContexts.get(target.chatId);
      const token = await accessToken();
      if (context?.sessionWebhook && (!context.sessionWebhookExpiry || context.sessionWebhookExpiry > Date.now())) {
        await postJson(context.sessionWebhook, { msgtype: "text", text: { content: text } }, token);
        return;
      }
      if (target.chatId.startsWith("c2c:")) {
        const userId = context?.senderStaffId ?? target.chatId.slice("c2c:".length);
        if (!userId) throw new Error("DingTalk direct recipient is unknown");
        await postJson(
          "https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend",
          {
            robotCode,
            userIds: [userId],
            msgKey: "sampleText",
            msgParam: JSON.stringify({ content: text }),
          },
          token,
        );
        return;
      }
      if (target.chatId.startsWith("group:")) {
        await postJson(
          "https://api.dingtalk.com/v1.0/robot/groupMessages/send",
          {
            openConversationId: target.chatId.slice("group:".length),
            robotCode,
            msgKey: "sampleText",
            msgParam: JSON.stringify({ content: text }),
          },
          token,
        );
        return;
      }
      throw new Error("Unknown DingTalk chat target");
    },

    onMessage(next: InboundHandler): void {
      handler = next;
    },

    status(): { status: ChannelRuntimeStatus; error?: string } {
      return { ...state };
    },
  };
}
