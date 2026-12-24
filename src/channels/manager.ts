import { existsSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  ChannelAdapter,
  ChannelDefinition,
  ChannelHostBridge,
  ChannelId,
  ChannelManagerOptions,
  ChannelProbeResult,
  ChannelStatusView,
  ChannelTarget,
  InboundMessage,
} from "./types.ts";
import { chunkText, configBoolean, DedupeCache, errorMessage, RateLimiter } from "./util.ts";
import { NotFoundError } from "../errors.ts";
import {
  archiveOutbox,
  collectOutbox,
  describeAttachments,
  saveInboundAttachments,
} from "./attachments.ts";
import { TextOutboxStore } from "./text-outbox.ts";

type PersistedChannels = {
  version: 1;
  channels: Record<string, Record<string, unknown>>;
  owners?: Record<string, string>;
  /** Legacy global owner from nova 1.x. Ignored on load because owners are per channel. */
  ownerId?: string;
};

type PersistedState = {
  version: 1;
  conversations: Record<string, string>;
};

const CHANNEL_IDS: ChannelId[] = ["feishu", "telegram", "discord", "dingtalk", "qq", "wechat", "whatsapp"];

/**
 * Names the speaker in a group reply.
 *
 * One platform token serves every bot in the account: a chat app such as
 * Telegram cannot deliver one bot's messages to another. The label is what
 * makes several members legible on a phone, and it costs one prefix.
 */
export function speakerLine(answer: string, speaker?: string): string {
  const name = speaker?.trim();
  return name ? `【${name}】${answer}` : answer;
}

const CHUNK_LIMITS: Record<ChannelId, number> = {
  telegram: 4_096,
  discord: 2_000,
  feishu: 4_000,
  dingtalk: 5_000,
  qq: 4_500,
  wechat: 1_800,
  whatsapp: 3_500,
};

/** How often the manager retries failed replies that are due for resend. */
const OUTBOX_FLUSH_INTERVAL_MS = 5_000;

const ownerField = {
  key: "ownerId",
  label: "Owner ID",
  type: "text" as const,
  help: "Optional. The first sender on this channel is bound automatically when empty.",
};

const DEFINITIONS: ChannelDefinition[] = [
  {
    id: "feishu",
    label: "Feishu / Lark",
    description: "Connect a Feishu or Lark bot through the streaming Events API.",
    docsUrl: "https://open.feishu.cn/document/server-docs/im-v1/message/events/receive",
    fields: [
      { key: "appId", label: "App ID", type: "text", required: true, placeholder: "cli_..." },
      { key: "appSecret", label: "App Secret", type: "password", required: true },
      { key: "verificationToken", label: "Verification Token", type: "text", placeholder: "Optional" },
      { key: "encryptKey", label: "Encrypt Key", type: "password", placeholder: "Optional" },
      { ...ownerField },
    ],
    supportsQr: false,
  },
  {
    id: "telegram",
    label: "Telegram",
    description: "Connect a Telegram bot with long polling.",
    docsUrl: "https://core.telegram.org/bots/api",
    fields: [
      { key: "botToken", label: "Bot Token", type: "password", required: true, placeholder: "123456:ABC..." },
      { key: "proxyUrl", label: "Proxy URL", type: "text", placeholder: "Optional, for example http://127.0.0.1:7890" },
      {
        key: "apiRoot",
        label: "API root",
        type: "text",
        placeholder: "Optional; a self-hosted Bot API server",
      },
      { ...ownerField },
    ],
    supportsQr: false,
  },
  {
    id: "discord",
    label: "Discord",
    description: "Connect a Discord bot to direct messages and servers.",
    docsUrl: "https://discord.com/developers/docs/intro",
    fields: [
      { key: "botToken", label: "Bot Token", type: "password", required: true },
      {
        key: "respondToMentionsOnly",
        label: "Respond to mentions only",
        type: "boolean",
        help: "When enabled, the bot ignores ordinary guild messages.",
      },
      {
        key: "channelIds",
        label: "Channel IDs",
        type: "text",
        placeholder: "Comma-separated channel IDs (optional)",
      },
      { ...ownerField },
    ],
    supportsQr: false,
  },
  {
    id: "dingtalk",
    label: "DingTalk",
    description: "Connect a DingTalk enterprise robot through Stream Mode.",
    docsUrl: "https://open.dingtalk.com/document/orgapp/stream",
    fields: [
      { key: "clientId", label: "Client ID", type: "text", required: true },
      { key: "clientSecret", label: "Client Secret", type: "password", required: true },
      { key: "robotCode", label: "Robot Code", type: "text", placeholder: "Optional, defaults to Client ID" },
      { ...ownerField },
    ],
    supportsQr: false,
  },
  {
    id: "qq",
    label: "QQ",
    description: "Connect an official QQ Bot through the Bot API v2 gateway.",
    docsUrl: "https://bot.q.qq.com/wiki/develop/api-v2/",
    fields: [
      { key: "appId", label: "App ID", type: "text", required: true },
      { key: "clientSecret", label: "Client Secret", type: "password", required: true },
      { key: "sandbox", label: "Sandbox", type: "boolean", help: "Use the QQ sandbox environment when supported." },
      { ...ownerField },
    ],
    supportsQr: false,
  },
  {
    id: "wechat",
    label: "WeChat",
    description: "Connect a Tencent iLink WeChat bot with QR onboarding.",
    docsUrl: "https://ilinkai.weixin.qq.com",
    fields: [
      {
        key: "botToken",
        label: "Bot Token",
        type: "password",
        placeholder: "Filled automatically after QR onboarding",
        help: "Leave empty to connect by scanning a QR code.",
      },
      {
        key: "ilinkBotId",
        label: "iLink Bot ID",
        type: "text",
        placeholder: "Filled automatically after QR onboarding",
      },
      { key: "baseUrl", label: "Base URL", type: "text", placeholder: "https://ilinkai.weixin.qq.com" },
      { key: "cdnBaseUrl", label: "CDN Base URL", type: "text", placeholder: "Optional" },
      {
        key: "getUpdatesBuf",
        label: "Update Cursor",
        type: "textarea",
        help: "Advanced: persisted long-poll cursor. Normally updated automatically.",
      },
      { ...ownerField },
    ],
    supportsQr: true,
  },
  {
    id: "whatsapp",
    label: "WhatsApp",
    description: "Connect a WhatsApp account by scanning a QR code.",
    docsUrl: "https://baileys.wiki/",
    fields: [{ ...ownerField }],
    supportsQr: true,
    riskNotice: "Unofficial WhatsApp Web client. Your number may be banned. Use a dedicated number.",
  },
];

function defaultChannels(): PersistedChannels {
  return { version: 1, channels: {} };
}

async function readJsonFile<T>(path: string): Promise<T | undefined> {
  if (!existsSync(path)) return undefined;
  const text = await readFile(path, "utf8");
  return JSON.parse(text) as T;
}

async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  await rename(temporary, path);
}

export class ChannelManager {
  private readonly dataDir: string;
  private readonly host: ChannelHostBridge;
  private readonly logger: NonNullable<ChannelManagerOptions["logger"]>;
  private readonly workspaceDir: string | undefined;
  private readonly definitions = new Map<ChannelId, ChannelDefinition>();
  private readonly adapters = new Map<ChannelId, ChannelAdapter>();
  private readonly runtimeErrors = new Map<ChannelId, string>();
  private readonly conversations = new Map<ChannelId, string>();
  private readonly conversationPromises = new Map<ChannelId, Promise<string>>();
  private readonly dedupe = new DedupeCache(1_000, 30 * 60 * 1_000);
  private readonly rateLimiter = new RateLimiter(6, 20, 2_000);
  private readonly throttledNotice = new Map<string, number>();
  private readonly queues = new Map<string, Promise<void>>();
  private readonly ownerPromises = new Map<ChannelId, Promise<string>>();
  private readonly deniedAt = new Map<string, number>();
  private readonly textOutbox: TextOutboxStore;
  private outboxTimer: ReturnType<typeof setInterval> | undefined;
  private flushing = false;
  private config: PersistedChannels = defaultChannels();
  private loaded = false;

  constructor(options: ChannelManagerOptions) {
    this.dataDir = options.dataDir;
    this.textOutbox = new TextOutboxStore(join(options.dataDir, "channels-outbox.json"));
    this.host = options.host;
    this.workspaceDir = options.workspaceDir;
    this.logger =
      options.logger ??
      ((level, message, detail) => {
        if (level === "error") console.error(`[channels] ${message}`, detail ?? "");
        else if (level === "warn") console.warn(`[channels] ${message}`, detail ?? "");
        else console.log(`[channels] ${message}`, detail ?? "");
      });
    for (const definition of DEFINITIONS) this.definitions.set(definition.id, definition);
  }

  async start(): Promise<void> {
    await this.load();
    await this.saveConfig();
    await Promise.allSettled(
      CHANNEL_IDS.filter((id) => this.isEnabled(id)).map(async (id) => {
        try {
          await this.startAdapter(id);
        } catch {
          // startAdapter records the error and keeps other channels independent.
        }
      }),
    );
    this.outboxTimer = setInterval(() => {
      void this.flushDueOutbox();
    }, OUTBOX_FLUSH_INTERVAL_MS);
    this.outboxTimer.unref?.();
  }

  async stop(): Promise<void> {
    if (this.outboxTimer) {
      clearInterval(this.outboxTimer);
      this.outboxTimer = undefined;
    }
    await Promise.allSettled(CHANNEL_IDS.map((id) => this.stopAdapter(id)));
  }

  getStatuses(): ChannelStatusView[] {
    return CHANNEL_IDS.map((id) => this.buildStatus(id));
  }

  getStatus(id: ChannelId): ChannelStatusView {
    return this.buildStatus(this.requireDefinition(id).id);
  }

  async updateChannel(id: ChannelId, config: Record<string, unknown>): Promise<ChannelStatusView> {
    const definition = this.requireDefinition(id);
    await this.load();
    const previous = this.channelConfig(id);
    const merged: Record<string, unknown> = { ...previous };
    for (const [key, value] of Object.entries(config)) {
      if (value === undefined) continue;
      const field = definition.fields.find((candidate) => candidate.key === key);
      if (field?.type === "password" && value === "***") continue;
      merged[key] = value;
    }
    if (Object.hasOwn(config, "ownerId")) {
      const owner = typeof merged.ownerId === "string" ? merged.ownerId.trim() : "";
      if (owner) {
        merged.ownerId = owner;
        this.config.owners = { ...this.config.owners, [id]: owner };
      } else {
        delete merged.ownerId;
        if (this.config.owners) delete this.config.owners[id];
      }
    }
    this.config.channels[id] = merged;
    await this.saveConfig();

    if (configBoolean(merged, "enabled", false)) {
      await this.stopAdapter(id);
      await this.startAdapter(id).catch(() => undefined);
    } else {
      await this.stopAdapter(id);
    }
    return this.buildStatus(id);
  }

  async startChannel(id: ChannelId): Promise<ChannelStatusView> {
    await this.load();
    const config = this.channelConfig(id);
    config.enabled = true;
    this.config.channels[id] = config;
    await this.saveConfig();
    await this.stopAdapter(id);
    await this.startAdapter(id).catch(() => undefined);
    return this.buildStatus(id);
  }

  async stopChannel(id: ChannelId): Promise<ChannelStatusView> {
    await this.load();
    const config = this.channelConfig(id);
    config.enabled = false;
    this.config.channels[id] = config;
    await this.saveConfig();
    await this.stopAdapter(id);
    return this.buildStatus(id);
  }

  async getQr(id: ChannelId): Promise<{ dataUrl: string; expiresAt?: number } | undefined> {
    const definition = this.requireDefinition(id);
    if (!definition.supportsQr) return undefined;
    await this.load();
    let adapter = this.adapters.get(id);
    if (adapter && (adapter.status().status === "error" || adapter.status().status === "stopped")) {
      await this.startAdapter(id);
      adapter = this.adapters.get(id);
    }
    if (!adapter && this.isEnabled(id)) {
      await this.startAdapter(id).catch(() => undefined);
      adapter = this.adapters.get(id);
    }
    if (!adapter?.getQr) return undefined;
    return adapter.getQr();
  }

  async sendTest(id: ChannelId, target: ChannelTarget, text: string): Promise<void> {
    this.requireDefinition(id);
    await this.load();
    if (!this.isEnabled(id)) throw new Error("Enable the channel before sending a test message");
    let adapter = this.adapters.get(id);
    if (!adapter) {
      adapter = await this.createAdapter(id);
      adapter.onMessage((message) => this.enqueueInbound(id, message));
      this.adapters.set(id, adapter);
    }
    let status = adapter.status().status;
    // A test send is how a user checks a freshly entered credential. Starting
    // a stopped adapter here is the only way that can work without asking them
    // to toggle the channel first.
    if (status === "stopped" || status === "error") {
      await this.startAdapter(id);
      const started = this.adapters.get(id);
      if (!started) {
        const failure = this.runtimeErrors.get(id) ?? "adapter did not start";
        throw new Error(`Channel failed to start: ${failure}`);
      }
      adapter = started;
      status = started.status().status;
    }
    if (status !== "connected") throw new Error(`Channel is not connected (${status})`);
    for (const part of chunkText(text, CHUNK_LIMITS[id])) await adapter.sendText(target, part);
  }

  /**
   * Checks credentials without starting the long-lived connection.
   *
   * This is what backs the "连接" button: the user pastes a token, we make one
   * authenticated call, and only then do we enable polling. A probe must never
   * throw, and it must not be able to leave a half-started adapter behind.
   */
  async probeChannel(
    id: ChannelId,
    override?: Record<string, unknown>,
  ): Promise<ChannelProbeResult> {
    this.requireDefinition(id);
    await this.load();
    const saved = this.channelConfig(id);
    const merged: Record<string, unknown> = { ...saved };
    for (const [key, value] of Object.entries(override ?? {})) {
      // A masked password means "keep the stored one", same as updateChannel.
      if (value === undefined || value === "***") continue;
      merged[key] = value;
    }
    let adapter: ChannelAdapter;
    try {
      adapter = await this.createAdapterWith(id, merged);
    } catch (error) {
      return { ok: false, error: errorMessage(error) };
    }
    if (!adapter.probe) {
      return { ok: false, error: `${this.requireDefinition(id).label} does not support a credential check` };
    }
    return adapter.probe();
  }

  getDefinitions(): ChannelDefinition[] {
    return DEFINITIONS.map((definition) => ({
      ...definition,
      fields: definition.fields.map((field) => ({ ...field })),
    }));
  }

  private requireDefinition(id: ChannelId): ChannelDefinition {
    const definition = this.definitions.get(id);
    if (!definition) throw new NotFoundError(`Unknown channel: ${String(id)}`);
    return definition;
  }

  private async load(): Promise<void> {
    if (this.loaded) return;
    const channelsDir = join(this.dataDir, "channels");
    await mkdir(channelsDir, { recursive: true });
    const configPath = join(channelsDir, "channels.json");
    const statePath = join(channelsDir, "state.json");
    try {
      const parsed = await readJsonFile<PersistedChannels>(configPath);
      if (parsed && parsed.version === 1 && parsed.channels && typeof parsed.channels === "object") {
        const owners: Record<string, string> = {};
        if (parsed.owners && typeof parsed.owners === "object") {
          for (const [id, owner] of Object.entries(parsed.owners)) {
            if (CHANNEL_IDS.includes(id as ChannelId) && typeof owner === "string" && owner.trim()) {
              owners[id] = owner.trim();
            }
          }
        }
        this.config = {
          version: 1,
          channels: Object.fromEntries(
            Object.entries(parsed.channels).filter(([, value]) => value !== null && typeof value === "object"),
          ),
          ...(Object.keys(owners).length > 0 ? { owners } : {}),
          ...(typeof parsed.ownerId === "string" && parsed.ownerId.trim() ? { ownerId: parsed.ownerId } : {}),
        };
      } else {
        this.config = defaultChannels();
        await this.saveConfig();
      }
    } catch (error) {
      this.logger("warn", "Could not read channels.json; starting with an empty configuration", {
        error: errorMessage(error),
      });
      this.config = defaultChannels();
    }

    try {
      const state = await readJsonFile<PersistedState>(statePath);
      if (state?.version === 1 && state.conversations && typeof state.conversations === "object") {
        for (const id of CHANNEL_IDS) {
          const conversationId = state.conversations[id];
          if (typeof conversationId === "string" && conversationId.length > 0) {
            this.conversations.set(id, conversationId);
          }
        }
      }
    } catch (error) {
      this.logger("warn", "Could not read channel state", { error: errorMessage(error) });
    }

    this.config.owners ??= {};
    for (const id of CHANNEL_IDS) {
      const configured = this.channelConfig(id).ownerId;
      if (typeof configured === "string" && configured.trim()) {
        this.config.owners[id] = configured.trim();
      }
    }
    this.loaded = true;
  }

  private channelConfig(id: ChannelId): Record<string, unknown> {
    const existing = this.config.channels[id];
    return existing && typeof existing === "object" ? { ...existing } : {};
  }

  private isEnabled(id: ChannelId): boolean {
    return configBoolean(this.channelConfig(id), "enabled", false);
  }

  private async saveConfig(): Promise<void> {
    const channelsDir = join(this.dataDir, "channels");
    await mkdir(channelsDir, { recursive: true });
    await writeJsonAtomic(join(channelsDir, "channels.json"), this.config);
  }

  private async saveState(): Promise<void> {
    const channelsDir = join(this.dataDir, "channels");
    await mkdir(channelsDir, { recursive: true });
    const state: PersistedState = {
      version: 1,
      conversations: Object.fromEntries(this.conversations),
    };
    await writeJsonAtomic(join(channelsDir, "state.json"), state);
  }

  private buildStatus(id: ChannelId): ChannelStatusView {
    const definition = this.requireDefinition(id);
    const config = this.channelConfig(id);
    const enabled = configBoolean(config, "enabled", false);
    const agentId = typeof config.agentId === "string" && config.agentId.trim() ? config.agentId.trim() : undefined;
    const adapter = this.adapters.get(id);
    const runtimeError = this.runtimeErrors.get(id);
    const adapterStatus = adapter?.status();
    let status = enabled ? (adapterStatus?.status ?? "stopped") : "disabled";
    let error = runtimeError ?? adapterStatus?.error;
    if (!enabled) {
      status = "disabled";
      error = undefined;
    } else if (runtimeError) {
      status = "error";
    }
    return {
      id,
      label: definition.label,
      description: definition.description,
      ...(definition.docsUrl ? { docsUrl: definition.docsUrl } : {}),
      status,
      enabled,
      ...(error ? { error } : {}),
      ...(adapterStatus?.qrDataUrl ? { qrDataUrl: adapterStatus.qrDataUrl } : {}),
      fields: definition.fields.map((field) => ({ ...field })),
      config: this.maskConfig(config, definition),
      supportsQr: definition.supportsQr,
      ...(definition.riskNotice ? { riskNotice: definition.riskNotice } : {}),
      ...(agentId ? { agentId } : {}),
    };
  }

  private maskConfig(config: Record<string, unknown>, definition: ChannelDefinition): Record<string, unknown> {
    const masked = { ...config };
    for (const field of definition.fields) {
      if (field.type !== "password") continue;
      const value = masked[field.key];
      if (typeof value === "string" && value.length > 0) masked[field.key] = "***";
      else if (value !== undefined && value !== null && value !== "") masked[field.key] = "***";
    }
    return masked;
  }

  private async startAdapter(id: ChannelId): Promise<void> {
    await this.stopAdapter(id);
    this.runtimeErrors.delete(id);
    try {
      const adapter = await this.createAdapter(id);
      adapter.onMessage((message) => this.enqueueInbound(id, message));
      this.adapters.set(id, adapter);
      await adapter.start();
    } catch (error) {
      const message = errorMessage(error);
      this.runtimeErrors.set(id, message);
      this.adapters.delete(id);
      this.logger("error", `Could not start ${this.requireDefinition(id).label}`, { error: message });
    }
  }

  private async stopAdapter(id: ChannelId): Promise<void> {
    const adapter = this.adapters.get(id);
    if (!adapter) return;
    this.adapters.delete(id);
    try {
      await adapter.stop();
    } catch (error) {
      this.logger("warn", `Could not stop ${this.requireDefinition(id).label}`, { error: errorMessage(error) });
    }
  }

  private async createAdapter(id: ChannelId): Promise<ChannelAdapter> {
    return this.createAdapterWith(id, this.channelConfig(id));
  }

  /** Builds an adapter from an explicit config, used by probe before a save. */
  private async createAdapterWith(id: ChannelId, config: Record<string, unknown>): Promise<ChannelAdapter> {
    switch (id) {
      case "telegram": {
        const { createTelegramAdapter } = await import("./telegram.ts");
        return createTelegramAdapter(config, this.dataDir);
      }
      case "discord": {
        const { createDiscordAdapter } = await import("./discord.ts");
        return createDiscordAdapter(config, this.dataDir);
      }
      case "feishu": {
        const { createFeishuAdapter } = await import("./feishu.ts");
        return createFeishuAdapter(config, this.dataDir);
      }
      case "dingtalk": {
        const { createDingTalkAdapter } = await import("./dingtalk.ts");
        return createDingTalkAdapter(config, this.dataDir);
      }
      case "qq": {
        const { createQQAdapter } = await import("./qq.ts");
        return createQQAdapter(config, this.dataDir);
      }
      case "wechat": {
        const { createWeChatAdapter } = await import("./wechat.ts");
        return createWeChatAdapter(config, this.dataDir);
      }
      case "whatsapp": {
        const { createWhatsAppAdapter } = await import("./whatsapp.ts");
        return createWhatsAppAdapter(config, this.dataDir);
      }
    }
  }

  private enqueueInbound(id: ChannelId, message: InboundMessage): Promise<void> {
    if (this.dedupe.isDuplicate(`${id}:${message.messageId}`)) return Promise.resolve();
    if (message.text.trim().length === 0 && (message.attachments?.length ?? 0) === 0) return Promise.resolve();
    const key = `${id}:${message.chatId}`;
    if (!this.rateLimiter.allow(key)) {
      void this.noticeThrottled(id, message);
      return Promise.resolve();
    }
    const previous = this.queues.get(key) ?? Promise.resolve();
    const next = previous
      .catch(() => undefined)
      .then(() => this.processInbound(id, message))
      .catch((error) => {
        this.logger("error", "Unhandled inbound channel error", {
          channel: id,
          messageId: message.messageId,
          error: errorMessage(error),
        });
      })
      .finally(() => {
        if (this.queues.get(key) === next) this.queues.delete(key);
      });
    this.queues.set(key, next);
    return next;
  }

  /** Tell a flooding chat once per ten minutes, not on every dropped message. */
  private async noticeThrottled(id: ChannelId, message: InboundMessage): Promise<void> {
    const adapter = this.adapters.get(id);
    if (!adapter) return;
    const key = `${id}:${message.chatId}`;
    const last = this.throttledNotice.get(key) ?? 0;
    if (Date.now() - last < 10 * 60_000) return;
    this.throttledNotice.set(key, Date.now());
    this.logger("warn", "Channel message rate limited", {
      channel: id,
      chatId: message.chatId,
    });
    await adapter
      .sendText(
        { chatId: message.chatId, threadId: message.threadId },
        "Too many messages in a row. Please wait a moment before sending again.",
      )
      .catch(() => undefined);
  }

  private async processInbound(id: ChannelId, message: InboundMessage): Promise<void> {
    const adapter = this.adapters.get(id);
    if (!adapter) return;
    const target: ChannelTarget = { chatId: message.chatId, threadId: message.threadId };
    try {
      const ownerId = await this.resolveOwner(id, message.senderId);
      if (ownerId !== message.senderId) {
        // Tell a stranger once, not on every message. In a group the second
        // option turns the bot into a spammer.
        const key = `${id}:${message.senderId}`;
        const lastDenied = this.deniedAt.get(key) ?? 0;
        if (Date.now() - lastDenied > 10 * 60_000) {
          this.deniedAt.set(key, Date.now());
          await adapter.sendText(target, "This bot is configured for a single user. Access denied.").catch(() => undefined);
        }
        return;
      }
      const conversationId = await this.ensureConversation(id);
      // A channel may be pointed at one bot or one group. Resolving on every
      // inbound message (rather than caching) means a deleted bot falls back
      // to the default assistant instead of breaking the channel.
      const requested = typeof this.channelConfig(id).agentId === "string" ? String(this.channelConfig(id).agentId).trim() : "";
      if (requested && this.host.resolveAgent) {
        const agent = await this.host.resolveAgent(requested).catch(() => undefined);
        if (agent && this.host.bindAgent) {
          await this.host.bindAgent(conversationId, agent).catch(() => undefined);
        }
      }
      await adapter.setTyping?.(target, true).catch(() => undefined);
      const saved = await this.saveInbound(id, message);
      const prompt = `${message.text.trim()}${describeAttachments(saved)}`.trim();
      // Some slash-ish commands make sense on the channel itself: a bare `y` or
      // `n` answers a pending approval without the user opening the web app.
      const verdict = prompt.toLowerCase();
      const approvalCmd = verdict.match(/^(y|yes|允许|同意|n|no|拒绝|不同意)(?:\s+(act_[0-9a-f]{12}))?$/);
      if (approvalCmd) {
        const pending = await this.host.pendingApprovals?.(conversationId).catch(() => undefined);
        const requestedActionId = approvalCmd[2];
        const approval = requestedActionId
          ? pending?.find((item) => item.actionId === requestedActionId)
          : pending?.[0];
        if (approval) {
          const allowed = /^(y|yes|允许|同意)$/.test(approvalCmd[1] ?? "");
          await this.host.decideApproval?.(approval.id, allowed);
          await adapter.sendText(target, allowed ? "已批准。" : "已拒绝。");
          await this.deliverOutbox(id, adapter, target);
          return;
        }
      }
      const result = await this.host.ask(conversationId, prompt, undefined, undefined, {
        source: "channel",
        ref: id,
      });
      const answer =
        result.status === "done" && result.answer?.trim()
          ? result.answer.trim()
          : result.status === "error"
            ? "Something went wrong while processing this message."
            : "I could not produce an answer. Please try again.";
      // One platform token serves the whole account, and a group turn may be
      // answered by any member. Naming the speaker in the reply is what makes
      // several bots legible in a chat app that cannot receive its own siblings.
      const speaker = await this.host.groupSpeaker?.(conversationId).catch(() => undefined);
      const spoken = speakerLine(answer, speaker);
      await this.flushTextOutbox(id, adapter);
      for (const part of chunkText(spoken, CHUNK_LIMITS[id])) await this.sendTextDurable(id, adapter, target, part);
      await this.deliverOutbox(id, adapter, target);
    } catch (error) {
      this.logger("error", "Channel message processing failed", {
        channel: id,
        messageId: message.messageId,
        error: errorMessage(error),
      });
      await adapter.sendText(target, "Something went wrong while processing this message.").catch(() => undefined);
    } finally {
      await adapter.setTyping?.(target, false).catch(() => undefined);
    }
  }

  /**
   * Saves any attached files under the account workspace so the agent can read
   * them with its normal file tools. A channel without a workspace still
   * answers text; the attachments are simply skipped.
   */
  private async saveInbound(id: ChannelId, message: InboundMessage) {
    if (!this.workspaceDir || !message.attachments?.length) return [];
    try {
      return await saveInboundAttachments(
        join(this.workspaceDir, "inbox"),
        id,
        message.messageId,
        message.attachments,
      );
    } catch (error) {
      this.logger("warn", "Could not save inbound attachments", {
        channel: id,
        messageId: message.messageId,
        error: errorMessage(error),
      });
      return [];
    }
  }

  /**
   * Files the agent wrote into `outbox/` are sent to the chat, then archived.
   * Only adapters that implement `sendFiles` take part; the rest keep text.
   */
  private async sendTextDurable(
    id: ChannelId,
    adapter: ChannelAdapter,
    target: ChannelTarget,
    text: string,
  ): Promise<void> {
    const entry = this.textOutbox.enqueue(id, target, text);
    try {
      await adapter.sendText(target, text);
      this.textOutbox.markSent(entry.id);
    } catch (error) {
      this.textOutbox.markFailed(entry.id, errorMessage(error));
      this.logger("warn", "Queued outbound text for retry after delivery failure", {
        channel: id,
        outboxId: entry.id,
        error: errorMessage(error),
      });
    }
  }

  async flushTextOutbox(id: ChannelId, adapter: ChannelAdapter): Promise<number> {
    let delivered = 0;
    for (const entry of this.textOutbox.due(id)) {
      try {
        await adapter.sendText(entry.target, entry.text);
        this.textOutbox.markSent(entry.id);
        delivered += 1;
      } catch (error) {
        this.textOutbox.markFailed(entry.id, errorMessage(error));
      }
    }
    return delivered;
  }

  /**
   * Sends due replies without waiting for another inbound message. A failed
   * send is queued with exponential backoff; this timer is what actually
   * replays it once the platform recovers and the retry time passes.
   */
  private async flushDueOutbox(): Promise<void> {
    if (this.flushing) return;
    this.flushing = true;
    try {
      for (const id of CHANNEL_IDS) {
        if (this.textOutbox.due(id).length === 0) continue;
        const adapter = this.adapters.get(id);
        if (!adapter) continue;
        const status = adapter.status().status;
        if (status === "error" || status === "disabled" || status === "stopped") continue;
        await this.flushTextOutbox(id, adapter);
      }
    } finally {
      this.flushing = false;
    }
  }

  private async deliverOutbox(
    id: ChannelId,
    adapter: ChannelAdapter,
    target: ChannelTarget,
  ): Promise<void> {
    if (!this.workspaceDir || !adapter.sendFiles) return;
    const outboxDir = join(this.workspaceDir, "outbox");
    const files = await collectOutbox(outboxDir);
    if (files.length === 0) return;
    try {
      await adapter.sendFiles(target, files);
      await archiveOutbox(outboxDir, files);
    } catch (error) {
      this.logger("warn", "Could not deliver outbound files", {
        channel: id,
        error: errorMessage(error),
      });
    }
  }

  /**
   * Each channel keeps its own owner so that the same person can talk to the
   * agent from several platforms whose sender ids are unrelated.
   */
  private async resolveOwner(id: ChannelId, senderId: string): Promise<string> {
    const configured = this.configuredOwner(id);
    if (configured) {
      this.owners()[id] = configured;
      return configured;
    }
    const owners = this.owners();
    const existing = owners[id];
    if (existing) return existing;
    const pending = this.ownerPromises.get(id);
    if (pending) return pending;

    const promise = (async () => {
      const latestConfigured = this.configuredOwner(id);
      if (latestConfigured) {
        this.owners()[id] = latestConfigured;
        return latestConfigured;
      }
      this.owners()[id] = senderId;
      await this.saveConfig();
      return senderId;
    })().finally(() => {
      this.ownerPromises.delete(id);
    });
    this.ownerPromises.set(id, promise);
    return promise;
  }

  private configuredOwner(id: ChannelId): string | undefined {
    const value = this.channelConfig(id).ownerId;
    return typeof value === "string" && value.trim() ? value.trim() : undefined;
  }

  private owners(): Record<string, string> {
    this.config.owners ??= {};
    return this.config.owners;
  }

  private async ensureConversation(id: ChannelId): Promise<string> {
    const cached = this.conversations.get(id);
    if (cached) return cached;
    const pending = this.conversationPromises.get(id);
    if (pending) return pending;
    const promise = (async () => {
      const definition = this.requireDefinition(id);
      const conversationId = await this.host.ensureConversation(id, definition.label);
      this.conversations.set(id, conversationId);
      await this.saveState();
      return conversationId;
    })().finally(() => {
      this.conversationPromises.delete(id);
    });
    this.conversationPromises.set(id, promise);
    return promise;
  }
}
