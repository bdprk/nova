import { Client, Events, GatewayIntentBits, Partials } from "discord.js";
import type { ChannelAdapter, ChannelRuntimeStatus, ChannelTarget, InboundHandler } from "./types.ts";
import type { InboundAttachment, OutboundAttachment } from "./attachments.ts";
import { probeFailure, probeRequest, runProbe } from "./probe.ts";
import { parseCsv, configBoolean, errorMessage, requiredString } from "./util.ts";

type DiscordAdapterState = {
  status: ChannelRuntimeStatus;
  error?: string;
};

type SendableChannel = {
  send(content: string | { files: { attachment: Uint8Array; name: string }[] }): Promise<unknown>;
  sendTyping?(): Promise<unknown>;
};

function isSendable(channel: unknown): channel is SendableChannel {
  return (
    channel !== null &&
    typeof channel === "object" &&
    "send" in channel &&
    typeof (channel as { send?: unknown }).send === "function"
  );
}

export function createDiscordAdapter(config: Record<string, unknown>, _dataDir: string): ChannelAdapter {
  const botToken = requiredString(config, "botToken", "Bot token");
  const respondToMentionsOnly = configBoolean(config, "respondToMentionsOnly", true);
  const channelIds = new Set(parseCsv(typeof config.channelIds === "string" ? config.channelIds : undefined));
  let handler: InboundHandler | undefined;
  let state: DiscordAdapterState = { status: "stopped" };
  let client: Client | undefined;

  function shouldHandleMessage(message: import("discord.js").Message): boolean {
    if (message.author.bot) return false;
    const isDirect = message.channel.isDMBased();
    if (isDirect) return true;
    if (channelIds.size > 0 && !channelIds.has(message.channelId)) return false;
    if (!respondToMentionsOnly) return channelIds.size === 0 || channelIds.has(message.channelId);
    return client?.user !== null && client?.user !== undefined ? message.mentions.has(client.user) : false;
  }

  async function inboundAttachments(
    message: import("discord.js").Message,
  ): Promise<InboundAttachment[]> {
    const files: InboundAttachment[] = [];
    for (const attachment of message.attachments.values()) {
      if (attachment.size > 20 * 1024 * 1024) continue;
      try {
        const response = await fetch(attachment.url);
        if (!response.ok) continue;
        files.push({
          name: attachment.name,
          mimeType: attachment.contentType ?? undefined,
          data: new Uint8Array(await response.arrayBuffer()),
        });
      } catch {
        // One bad CDN response should not drop the rest of the message.
      }
    }
    return files;
  }

  return {
    id: "discord",
    label: "Discord",

    async start(): Promise<void> {
      if (state.status === "connected" || state.status === "starting") return;
      state = { status: "starting" };
      const instance = new Client({
        intents: [
          GatewayIntentBits.Guilds,
          GatewayIntentBits.GuildMessages,
          GatewayIntentBits.DirectMessages,
          GatewayIntentBits.MessageContent,
        ],
        partials: [Partials.Channel],
      });
      client = instance;
      instance.on(Events.MessageCreate, (message) => {
        if (!shouldHandleMessage(message)) return;
        const content = message.content.trim();
        if (!content && message.attachments.size === 0) return;
        void (async () => {
          const attachments = await inboundAttachments(message);
          await handler?.({
            channel: "discord",
            messageId: message.id,
            chatId: message.channelId,
            chatType: message.channel.isDMBased() ? "direct" : "group",
            senderId: message.author.id,
            senderName: message.author.globalName ?? message.author.username,
            text: content,
            timestamp: message.createdTimestamp,
            ...(message.channel.isThread() ? { threadId: message.channelId } : {}),
            ...(attachments.length > 0 ? { attachments } : {}),
          });
        })().catch(() => undefined);
      });
      instance.on(Events.Error, (error) => {
        state = { status: "error", error: errorMessage(error) };
      });

      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          reject(new Error("Discord connection timed out"));
        }, 30_000);
        instance.once(Events.ClientReady, () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          state = { status: "connected" };
          resolve();
        });
        instance.login(botToken).catch((error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          state = { status: "error", error: errorMessage(error) };
          reject(error);
        });
      });
    },

    async stop(): Promise<void> {
      const active = client;
      client = undefined;
      if (active) await active.destroy();
      state = { status: "stopped" };
    },

    async sendText(target: ChannelTarget, text: string): Promise<void> {
      if (!client) throw new Error("Discord is not started");
      const channelId = target.threadId ?? target.chatId;
      const channel = await client.channels.fetch(channelId);
      if (!isSendable(channel)) throw new Error("Discord channel cannot receive messages");
      await channel.send(text);
    },

    async sendFiles(target: ChannelTarget, files: OutboundAttachment[]): Promise<void> {
      if (!client) throw new Error("Discord is not started");
      const channelId = target.threadId ?? target.chatId;
      const channel = await client.channels.fetch(channelId);
      if (!isSendable(channel)) throw new Error("Discord channel cannot receive files");
      await channel.send({ files: files.map((file) => ({ attachment: file.data, name: file.name })) });
    },

    async setTyping(target: ChannelTarget, typing: boolean): Promise<void> {
      if (!client || !typing) return;
      const channel = await client.channels.fetch(target.threadId ?? target.chatId);
      if (isSendable(channel) && channel.sendTyping) await channel.sendTyping();
    },

    onMessage(next: InboundHandler): void {
      handler = next;
    },

    status(): { status: ChannelRuntimeStatus; error?: string } {
      return { ...state };
    },

    probe: () =>
      runProbe(async () => {
        const response = await probeRequest("https://discord.com/api/v10/users/@me", {
          headers: { authorization: `Bot ${botToken}` },
        });
        if (!response.ok) return probeFailure(response);
        const body = response.body as { username?: string; discriminator?: string; global_name?: string };
        const name = body.global_name ?? body.username ?? "";
        const tag = body.discriminator && body.discriminator !== "0" ? `${name}#${body.discriminator}` : name;
        return { ok: true, ...(tag ? { identity: tag } : {}) };
      }),
  };
}
