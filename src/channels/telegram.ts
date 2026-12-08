import { Bot } from "grammy";
import { HttpsProxyAgent } from "https-proxy-agent";
import type { ChannelAdapter, ChannelRuntimeStatus, ChannelTarget, InboundHandler, InboundMessage } from "./types.ts";
import { errorMessage, requiredString } from "./util.ts";

type TelegramAdapterState = {
  status: ChannelRuntimeStatus;
  error?: string;
};

export function createTelegramAdapter(config: Record<string, unknown>, _dataDir: string): ChannelAdapter {
  const botToken = requiredString(config, "botToken", "Bot token");
  const proxyUrl = typeof config.proxyUrl === "string" ? config.proxyUrl.trim() : "";
  let handler: InboundHandler | undefined;
  let state: TelegramAdapterState = { status: "stopped" };
  let bot: Bot | undefined;
  let stopping = false;

  function createBot(): Bot {
    const options = proxyUrl
      ? {
          client: {
            baseFetchConfig: {
              agent: new HttpsProxyAgent(proxyUrl),
            },
          },
        }
      : undefined;
    return new Bot(botToken, options as never);
  }

  async function handleMessage(message: InboundMessage): Promise<void> {
    if (!handler) return;
    await handler(message);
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
      bot.on("message:text", (ctx) => {
        const message = ctx.message;
        const chatType = ctx.chat.type === "private" ? "direct" : "group";
        void handleMessage({
          channel: "telegram",
          messageId: String(message.message_id),
          chatId: String(ctx.chat.id),
          chatType,
          senderId: String(ctx.from.id),
          senderName: [ctx.from.first_name, ctx.from.last_name].filter(Boolean).join(" ") || ctx.from.username,
          text: message.text,
          timestamp: message.date * 1_000,
          ...(message.message_thread_id !== undefined ? { threadId: String(message.message_thread_id) } : {}),
        }).catch(() => undefined);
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
  };
}
