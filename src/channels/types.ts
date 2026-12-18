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
  /** Bot or group the user picked to answer here, encoded as "bot:<id>" or "group:<id>". */
  agentId?: string;
};

export type ChannelStatusView = {
  id: ChannelId;
  label: string;
  description: string;
  docsUrl?: string;
  status: ChannelRuntimeStatus;
  enabled: boolean;
  error?: string;
  qrDataUrl?: string;
  fields: ChannelField[];
  config: Record<string, unknown>;
  supportsQr: boolean;
  riskNotice?: string;
};

export type ChannelProbeResult = {
  ok: boolean;
  /** Human-readable identity of the bot/account, e.g. "@my_bot" or a team name. */
  identity?: string;
  /** Failure detail when ok is false. */
  error?: string;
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
  /** Cheap credential check that does not start the long-lived connection. */
  probe?(): Promise<ChannelProbeResult>;
}

export interface ChannelHostBridge {
  ensureConversation(channelId: ChannelId, title: string): Promise<string>;
  ask(
    conversationId: string,
    text: string,
    requestId?: string,
    timeoutMs?: number,
    /**
     * Why this turn happened. The host records it in the transcript so the usage
     * ledger can attribute the spend; a channel passes `channel` with its id.
     */
    origin?: { source: "chat" | "channel" | "routine" | "reminder" | "handoff" | "brief"; ref?: string },
  ): Promise<{ status: "done" | "unanswered" | "error"; answer?: string; reason?: string }>;
  /**
   * Resolves the bot or group an inbound channel message should go to.
   *
   * The manager asks on every message rather than caching, so deleting a bot
   * or group in the web UI takes effect on the next inbound text instead of
   * failing until the account is reopened.
   */
  resolveAgent?(
    agentId: string,
  ): Promise<{ kind: "bot" | "group"; id: string; name: string } | undefined>;
  /** Applies the resolved agent to the channel's dedicated conversation. */
  bindAgent?(conversationId: string, agent: { kind: "bot" | "group"; id: string }): Promise<void>;
  /**
   * Pending approvals for a conversation, so the channel can answer with a text
   * `y/n` instead of the user opening the web app.
   */
  pendingApprovals?(conversationId: string): Promise<Array<{ id: string; actionId?: string; tool: string; summary: string }>>;
  /** Decides one approval from the channel; `allow` true means approved. */
  decideApproval?(id: string, allow: boolean): Promise<{ status: string }>;
  /** The active speaker of a group chat, so a reply can name who answered. */
  groupSpeaker?(conversationId: string): Promise<string | undefined>;
}

export type ChannelManagerOptions = {
  dataDir: string;
  host: ChannelHostBridge;
  /** Base for inbound and outbound files; normally the account workspace. */
  workspaceDir?: string;
  logger?: (level: "info" | "warn" | "error", message: string, detail?: unknown) => void;
};

export type ChannelAdapterFactory = (config: Record<string, unknown>, dataDir: string) => ChannelAdapter;
