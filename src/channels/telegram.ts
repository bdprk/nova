import { Bot, InputFile } from "grammy";
import { HttpsProxyAgent } from "https-proxy-agent";
import type {
  ChannelAdapter,
  ChannelRuntimeStatus,
  ChannelTarget,
  InboundHandler,
  InboundMessage,
} from "./types.ts";
import type { InboundAttachment, OutboundAttachment } from "./attachments.ts";
import { downloadFile } from "./attachments.ts";
import { probeFailure, probeRequest, probeRequestViaAgent, runProbe } from "./probe.ts";
import { errorMessage, requiredString } from "./util.ts";

type TelegramAdapterState = {
  status: ChannelRuntimeStatus;
  error?: string;
};

type TelegramMessage = {
  message_id: number;
  document?: { file_id: string; file_name?: string; mime_type?: string };
  photo?: { file_id: string }[];
  audio?: { file_id: string; file_name?: string; mime_type?: string };
  video?: { file_id: string; file_name?: string; mime_type?: string };
  voice?: { file_id: string; mime_type?: string };
  video_note?: { file_id: string };
  sticker?: { file_id: string; is_animated: boolean };
};

export function createTelegramAdapter(config: Record<string, unknown>, _dataDir: string): ChannelAdapter {
  const botToken = requiredString(config, "botToken", "Bot token");
  const proxyUrl = typeof config.proxyUrl === "string" ? config.proxyUrl.trim() : "";
  // Telegram's hosted Bot API is the default. A self-hosted Bot API server (or
  // a local stand-in in tests) is addressed by pointing this at its root.
  const apiRoot =
    typeof config.apiRoot === "string" && config.apiRoot.trim().length > 0
      ? config.apiRoot.trim().replace(/\/+$/, "")
      : "https://api.telegram.org";
  let handler: InboundHandler | undefined;
  let state: TelegramAdapterState = { status: "stopped" };
  let bot: Bot | undefined;
  let stopping = false;

  function fileUrl(filePath: string): string {
    // A self-hosted Bot API serving local files returns a path that already
    // includes its own /file/ route.
    return filePath.startsWith("/")
      ? `${apiRoot}/file/bot${botToken}${filePath}`
      : `${apiRoot}/file/bot${botToken}/${filePath}`;
  }

  function createBot(): Bot {
    const client: Record<string, unknown> = {
      ...(apiRoot === "https://api.telegram.org" ? {} : { apiRoot }),
    };
    if (proxyUrl) client.baseFetchConfig = { agent: new HttpsProxyAgent(proxyUrl) };
    const options = Object.keys(client).length > 0 ? { client } : undefined;
    return new Bot(botToken, options as never);
  }

  async function handleMessage(message: InboundMessage): Promise<void> {
    if (!handler) return;
    await handler(message);
  }

  /**
   * Telegram sends a file as its own message, often with a caption instead of
   * text. The largest photo size is the only one worth downloading.
   */
  async function inboundAttachments(ctx: {
    message: TelegramMessage;
    api: Bot["api"];
  }): Promise<InboundAttachment[]> {
    const message = ctx.message;
    const files: InboundAttachment[] = [];
    const take = async (fileId: string, name: string, mimeType?: string) => {
      const link = await ctx.api.getFile(fileId);
      if (!link.file_path) return;
      const data = await downloadFile(fileUrl(link.file_path), proxyUrl || undefined);
      files.push({ name, mimeType, data });
    };
    try {
      if (message.document) {
        await take(message.document.file_id, message.document.file_name ?? `document-${message.message_id}`, message.document.mime_type);
      }
      if (message.photo?.length) {
        const largest = message.photo[message.photo.length - 1];
        await take(largest.file_id, `photo-${message.message_id}.jpg`, "image/jpeg");
      }
      if (message.audio) {
        await take(message.audio.file_id, message.audio.file_name ?? `audio-${message.message_id}.mp3`, message.audio.mime_type);
      }
      if (message.video) {
        await take(message.video.file_id, message.video.file_name ?? `video-${message.message_id}.mp4`, message.video.mime_type);
      }
      if (message.voice) {
        await take(message.voice.file_id, `voice-${message.message_id}.ogg`, message.voice.mime_type);
      }
      if (message.video_note) {
        await take(message.video_note.file_id, `video-note-${message.message_id}.mp4`, "video/mp4");
      }
      if (message.sticker && !message.sticker.is_animated) {
        await take(message.sticker.file_id, `sticker-${message.message_id}.webp`, "image/webp");
      }
    } catch {
      // A failed download must not drop the text; the turn runs without it.
    }
    return files;
  }

  return {
    id: "telegram",
    label: "Telegram",

    async start(): Promise<void> {
      if (state.status === "connected" || state.status === "starting") return;
      stopping = false;
      state = { status: "starting" };
      bot = createBot();
      bot.catch((error) => {
        state = { status: "error", error: errorMessage(error) };
      });
      bot.on("message", (ctx) => {
        const message = ctx.message;
        const text = "text" in message && typeof message.text === "string" ? message.text : (message.caption ?? "");
        const hasFile = Boolean(
          message.document ?? message.photo ?? message.audio ?? message.video ?? message.voice ?? message.video_note ?? message.sticker,
        );
        if (!text.trim() && !hasFile) return;
        const chatType = ctx.chat.type === "private" ? "direct" : "group";
        void (async () => {
          const attachments = await inboundAttachments(ctx as never);
          await handleMessage({
            channel: "telegram",
            messageId: String(message.message_id),
            chatId: String(ctx.chat.id),
            chatType,
            senderId: String(ctx.from.id),
            senderName: [ctx.from.first_name, ctx.from.last_name].filter(Boolean).join(" ") || ctx.from.username,
            text,
            timestamp: message.date * 1_000,
            ...(message.message_thread_id !== undefined ? { threadId: String(message.message_thread_id) } : {}),
            ...(attachments.length > 0 ? { attachments } : {}),
          });
        })().catch(() => undefined);
      });

      try {
        await bot.init();
        state = { status: "connected" };
        void bot.start().catch((error) => {
          if (!stopping) state = { status: "error", error: errorMessage(error) };
        });
      } catch (error) {
        state = { status: "error", error: errorMessage(error) };
        throw error;
      }
    },

    async stop(): Promise<void> {
      stopping = true;
      const active = bot;
      bot = undefined;
      if (active) await active.stop().catch(() => undefined);
      state = { status: "stopped" };
    },

    async sendText(target: ChannelTarget, text: string): Promise<void> {
      if (!bot) throw new Error("Telegram is not started");
      await bot.api.sendMessage(target.chatId, text, {
        ...(target.threadId ? { message_thread_id: Number(target.threadId) } : {}),
        ...(target.replyToMessageId
          ? { reply_parameters: { message_id: Number(target.replyToMessageId), allow_sending_without_reply: true } }
          : {}),
      });
    },

    async sendFiles(target: ChannelTarget, files: OutboundAttachment[]): Promise<void> {
      if (!bot) throw new Error("Telegram is not started");
      for (const file of files) {
        await bot.api.sendDocument(
          target.chatId,
          new InputFile(file.data, file.name),
          {
            ...(target.threadId ? { message_thread_id: Number(target.threadId) } : {}),
            ...(target.replyToMessageId
              ? { reply_parameters: { message_id: Number(target.replyToMessageId), allow_sending_without_reply: true } }
              : {}),
          },
        );
      }
    },

    async setTyping(target: ChannelTarget, typing: boolean): Promise<void> {
      if (!bot || !typing) return;
      await bot.api.sendChatAction(target.chatId, "typing", {
        ...(target.threadId ? { message_thread_id: Number(target.threadId) } : {}),
      });
    },

    onMessage(next: InboundHandler): void {
      handler = next;
    },

    status(): { status: ChannelRuntimeStatus; error?: string } {
      return { ...state };
    },

    probe: () =>
      runProbe(async () => {
        const url = `${apiRoot}/bot${botToken}/getMe`;
        const response = proxyUrl
          ? await probeRequestViaAgent(url, new HttpsProxyAgent(proxyUrl) as never)
          : await probeRequest(url);
        if (!response.ok) return probeFailure(response);
        const body = response.body as { ok?: boolean; result?: { username?: string; first_name?: string } };
        if (!body?.ok) return probeFailure(response);
        const username = body.result?.username;
        const name = body.result?.first_name;
        return { ok: true, ...(username ? { identity: `@${username}` } : name ? { identity: name } : {}) };
      }),
  };
}
