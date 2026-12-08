import { Client, EventDispatcher, WSClient } from "@larksuiteoapi/node-sdk";
import type { ChannelAdapter, ChannelRuntimeStatus, ChannelTarget, InboundHandler } from "./types.ts";
import { errorMessage, requiredString } from "./util.ts";

type FeishuAdapterState = {
  status: ChannelRuntimeStatus;
  error?: string;
};

type FeishuEvent = {
  sender: { sender_id?: { union_id?: string; user_id?: string; open_id?: string }; sender_type: string };
  message: {
    message_id: string;
    chat_id: string;
    thread_id?: string;
    chat_type: string;
    message_type: string;
    content: string;
    create_time: string;
    mentions?: Array<{ key: string; name: string }>;
  };
};

export function createFeishuAdapter(config: Record<string, unknown>, _dataDir: string): ChannelAdapter {
  const appId = requiredString(config, "appId", "App ID");
  const appSecret = requiredString(config, "appSecret", "App secret");
  const verificationToken = typeof config.verificationToken === "string" ? config.verificationToken.trim() : "";
  const encryptKey = typeof config.encryptKey === "string" ? config.encryptKey.trim() : "";
  let handler: InboundHandler | undefined;
  let state: FeishuAdapterState = { status: "stopped" };
  let client: Client | undefined;
  let wsClient: WSClient | undefined;

  async function handleEvent(data: FeishuEvent): Promise<void> {
    if (!handler || data.sender.sender_type === "app") return;
    const message = data.message;
    if (message.message_type !== "text") return;
    let text = "";
    try {
      const parsed = JSON.parse(message.content) as { text?: unknown };
      text = typeof parsed.text === "string" ? parsed.text : "";
    } catch {
      return;
    }
    for (const mention of message.mentions ?? []) text = text.split(mention.key).join("");
    text = text.replace(/\s+/g, " ").trim();
    if (!text) return;
    await handler({
      channel: "feishu",
      messageId: message.message_id,
      chatId: message.chat_id,
      chatType: message.chat_type === "p2p" ? "direct" : "group",
      senderId:
        data.sender.sender_id?.open_id ??
        data.sender.sender_id?.user_id ??
        data.sender.sender_id?.union_id ??
        "unknown",
      text,
      timestamp: Number(message.create_time) || Date.now(),
      ...(message.thread_id ? { threadId: message.thread_id } : {}),
    });
  }

  return {
    id: "feishu",
    label: "Feishu / Lark",

    async start(): Promise<void> {
      if (state.status === "connected" || state.status === "starting") return;
      state = { status: "starting" };
      client = new Client({ appId, appSecret });
      const dispatcher = new EventDispatcher({
        ...(verificationToken ? { verificationToken } : {}),
        ...(encryptKey ? { encryptKey } : {}),
      });
      dispatcher.register({
        "im.message.receive_v1": (data) => handleEvent(data as FeishuEvent).catch(() => undefined),
      });
      const ws = new WSClient({
        appId,
        appSecret,
        autoReconnect: true,
        onReady: () => {
          state = { status: "connected" };
        },
        onError: (error) => {
          state = { status: "error", error: errorMessage(error) };
        },
        onReconnecting: () => {
          state = { status: "starting" };
        },
        onReconnected: () => {
          state = { status: "connected" };
        },
      });
      wsClient = ws;
      void ws.start({ eventDispatcher: dispatcher }).catch((error) => {
        state = { status: "error", error: errorMessage(error) };
      });
    },

    async stop(): Promise<void> {
      const active = wsClient;
      wsClient = undefined;
      if (active) active.close({ force: true });
      client = undefined;
      state = { status: "stopped" };
    },

    async sendText(target: ChannelTarget, text: string): Promise<void> {
      if (!client) throw new Error("Feishu is not started");
      const response = await client.im.v1.message.create({
        params: {
          receive_id_type: target.chatId.startsWith("oc_") ? "chat_id" : "open_id",
        },
        data: {
          receive_id: target.chatId,
          msg_type: "text",
          content: JSON.stringify({ text }),
        },
      });
      if (!response || (response.code !== undefined && response.code !== 0)) {
        throw new Error(`Feishu send failed: ${response?.msg ?? "unknown error"}`);
      }
    },

    onMessage(next: InboundHandler): void {
      handler = next;
    },

    status(): { status: ChannelRuntimeStatus; error?: string } {
      return { ...state };
    },
  };
}
