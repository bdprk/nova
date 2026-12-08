import { Client, EventDispatcher, WSClient } from "@larksuiteoapi/node-sdk";
import type { InboundAttachment, OutboundAttachment } from "./attachments.ts";
import { guessMimeType, MAX_ATTACHMENT_BYTES, safeFileName } from "./attachments.ts";
import type { ChannelAdapter, ChannelRuntimeStatus, ChannelTarget, InboundHandler } from "./types.ts";
import { probeFailure, probeRequest, runProbe } from "./probe.ts";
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

/** Feishu caps image uploads at 10 MB; larger images go up as plain files. */
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

async function streamToBuffer(stream: NodeJS.ReadableStream): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    total += buffer.byteLength;
    if (total > MAX_ATTACHMENT_BYTES) throw new Error("File is larger than the 20 MB limit");
    chunks.push(buffer);
  }
  return new Uint8Array(Buffer.concat(chunks));
}

/** Feishu only accepts a small set of `file_type` values, so map by extension. */
function fileTypeFor(name: string): "opus" | "mp4" | "pdf" | "doc" | "xls" | "ppt" | "stream" {
  const lower = name.toLowerCase();
  if (lower.endsWith(".opus") || lower.endsWith(".ogg")) return "opus";
  if (lower.endsWith(".mp4")) return "mp4";
  if (lower.endsWith(".pdf")) return "pdf";
  if (lower.endsWith(".doc") || lower.endsWith(".docx")) return "doc";
  if (lower.endsWith(".xls") || lower.endsWith(".xlsx")) return "xls";
  if (lower.endsWith(".ppt") || lower.endsWith(".pptx")) return "ppt";
  return "stream";
}

export function createFeishuAdapter(config: Record<string, unknown>, _dataDir: string): ChannelAdapter {
  const appId = requiredString(config, "appId", "App ID");
  const appSecret = requiredString(config, "appSecret", "App secret");
  const verificationToken = typeof config.verificationToken === "string" ? config.verificationToken.trim() : "";
  const encryptKey = typeof config.encryptKey === "string" ? config.encryptKey.trim() : "";
  let handler: InboundHandler | undefined;
  let state: FeishuAdapterState = { status: "stopped" };
  let client: Client | undefined;
  let wsClient: WSClient | undefined;

  /**
   * Turns a Feishu message into text plus files. Feishu sends each file as its
   * own message type, so an image or document arrives with no caption at all.
   */
  async function readMessage(message: FeishuEvent["message"]): Promise<{ text: string; attachments: InboundAttachment[] }> {
    let parsed: Record<string, unknown> = {};
    try {
      parsed = JSON.parse(message.content) as Record<string, unknown>;
    } catch {
      return { text: "", attachments: [] };
    }
    if (message.message_type === "text") {
      let text = typeof parsed.text === "string" ? parsed.text : "";
      for (const mention of message.mentions ?? []) text = text.split(mention.key).join("");
      return { text: text.replace(/\s+/g, " ").trim(), attachments: [] };
    }
    const isImage = message.message_type === "image";
    const key = typeof (isImage ? parsed.image_key : parsed.file_key) === "string"
      ? ((isImage ? parsed.image_key : parsed.file_key) as string)
      : "";
    if (!key || !client) return { text: "", attachments: [] };
    const declared = typeof parsed.file_name === "string" ? parsed.file_name : "";
    const fallback =
      message.message_type === "audio"
        ? `audio-${message.message_id}.opus`
        : message.message_type === "media"
          ? `video-${message.message_id}.mp4`
          : `image-${message.message_id}.png`;
    try {
      const response = await client.im.v1.messageResource.get({
        params: { type: isImage ? "image" : "file" },
        path: { message_id: message.message_id, file_key: key },
      });
      const data = await streamToBuffer(response.getReadableStream());
      const name = safeFileName(declared || fallback, fallback);
      return { text: "", attachments: [{ name, mimeType: guessMimeType(name), data }] };
    } catch {
      // A failed download keeps the message: the agent answers without the file.
      return { text: "", attachments: [] };
    }
  }

  async function handleEvent(data: FeishuEvent): Promise<void> {
    if (!handler || data.sender.sender_type === "app") return;
    const message = data.message;
    const { text, attachments } = await readMessage(message);
    if (!text && attachments.length === 0) return;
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
      ...(attachments.length > 0 ? { attachments } : {}),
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

    async sendFiles(target: ChannelTarget, files: OutboundAttachment[]): Promise<void> {
      const active = client;
      if (!active) throw new Error("Feishu is not started");
      const receiveIdType = target.chatId.startsWith("oc_") ? "chat_id" : "open_id";
      for (const file of files) {
        const name = safeFileName(file.name);
        const asImage = file.mimeType.startsWith("image/") && file.data.byteLength <= MAX_IMAGE_BYTES;
        let messageType: "image" | "file";
        let content: string;
        if (asImage) {
          const uploaded = await active.im.v1.image.create({
            data: { image_type: "message", image: Buffer.from(file.data) },
          });
          if (!uploaded?.image_key) throw new Error("Feishu image upload failed");
          messageType = "image";
          content = JSON.stringify({ image_key: uploaded.image_key });
        } else {
          const uploaded = await active.im.v1.file.create({
            data: {
              file_type: fileTypeFor(name),
              file_name: name,
              file: Buffer.from(file.data),
            },
          });
          if (!uploaded?.file_key) throw new Error("Feishu file upload failed");
          messageType = "file";
          content = JSON.stringify({ file_key: uploaded.file_key });
        }
        const response = await active.im.v1.message.create({
          params: { receive_id_type: receiveIdType },
          data: { receive_id: target.chatId, msg_type: messageType, content },
        });
        if (!response || (response.code !== undefined && response.code !== 0)) {
          throw new Error(`Feishu send failed: ${response?.msg ?? "unknown error"}`);
        }
      }
    },

    onMessage(next: InboundHandler): void {
      handler = next;
    },

    status(): { status: ChannelRuntimeStatus; error?: string } {
      return { ...state };
    },

    probe: () =>
      runProbe(async () => {
        const response = await probeRequest(
          "https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal",
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
          },
        );
        if (!response.ok) return probeFailure(response);
        const body = response.body as { code?: number; tenant_access_token?: string };
        if (body.code !== 0 || !body.tenant_access_token) return probeFailure(response);
        return { ok: true, identity: appId };
      }),
  };
}
