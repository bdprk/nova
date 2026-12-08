import type { InboundAttachment, OutboundAttachment } from "./attachments.ts";

export type ChannelId = "feishu" | "telegram" | "discord" | "dingtalk" | "qq" | "wechat" | "whatsapp";

export type ChannelRuntimeStatus = "disabled" | "stopped" | "starting" | "connected" | "error" | "qr_required";

export type ChannelChatType = "direct" | "group" | "channel";

export type ChannelTarget = { chatId: string; threadId?: string; replyToMessageId?: string };

export type InboundMessage = {
  channel: ChannelId;
  messageId: string;
  chatId: string;
  chatType: ChannelChatType;
  senderId: string;
  senderName?: string;
  text: string;
  timestamp: number;
  threadId?: string;
  /** Files the sender attached; the manager saves them before asking the agent. */
  attachments?: InboundAttachment[];
};

export type InboundHandler = (message: InboundMessage) => Promise<void>;

export type ChannelField = {
  key: string;
  label: string;
  type: "text" | "password" | "number" | "boolean" | "textarea";
  required?: boolean;
  placeholder?: string;
  help?: string;
};

export type ChannelDefinition = {
  id: ChannelId;
  label: string;
  description: string;
  docsUrl?: string;
  fields: ChannelField[];
  supportsQr: boolean;
  riskNotice?: string;
};

export type ChannelStatusView = {
  id: ChannelId;
  label: string;
  description: string;
  status: ChannelRuntimeStatus;
  enabled: boolean;
  error?: string;
  qrDataUrl?: string;
  fields: ChannelField[];
  config: Record<string, unknown>;
  supportsQr: boolean;
  riskNotice?: string;
};

export interface ChannelAdapter {
  readonly id: ChannelId;
  readonly label: string;
  start(): Promise<void>;
  stop(): Promise<void>;
  sendText(target: ChannelTarget, text: string): Promise<void>;
  sendFiles?(target: ChannelTarget, files: OutboundAttachment[]): Promise<void>;
  setTyping?(target: ChannelTarget, typing: boolean): Promise<void>;
  onMessage(handler: InboundHandler): void;
  status(): { status: ChannelRuntimeStatus; error?: string; qrDataUrl?: string };
  getQr?(): Promise<{ dataUrl: string; expiresAt?: number } | undefined>;
}

export interface ChannelHostBridge {
  ensureConversation(channelId: ChannelId, title: string): Promise<string>;
  ask(
    conversationId: string,
    text: string,
  ): Promise<{ status: "done" | "unanswered" | "error"; answer?: string; reason?: string }>;
}

export type ChannelManagerOptions = {
  dataDir: string;
  host: ChannelHostBridge;
  /** Base for inbound and outbound files; normally the account workspace. */
  workspaceDir?: string;
  logger?: (level: "info" | "warn" | "error", message: string, detail?: unknown) => void;
};

export type ChannelAdapterFactory = (config: Record<string, unknown>, dataDir: string) => ChannelAdapter;
