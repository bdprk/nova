import { randomBytes } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import QRCode from "qrcode";
import type { ChannelAdapter, ChannelRuntimeStatus, ChannelTarget, InboundHandler } from "./types.ts";
import { runProbe } from "./probe.ts";
import { configString, errorMessage } from "./util.ts";

const DEFAULT_BASE_URL = "https://ilinkai.weixin.qq.com";
const CHANNEL_VERSION = "1.0.0";
const BOT_AGENT = "nova/1.0.0";
const ILINK_CLIENT_VERSION = String((1 << 16) | (0 << 8) | 0);
const MESSAGE_TYPE_BOT = 2;
const MESSAGE_ITEM_TEXT = 1;
const MESSAGE_STATE_FINISHED = 2;

type WeChatAdapterState = {
  status: ChannelRuntimeStatus;
  error?: string;
  qrDataUrl?: string;
};

type WeChatAuth = {
  botToken: string;
  ilinkBotId: string;
  baseUrl?: string;
};

type WeChatMessageItem = {
  type?: number;
  text_item?: { text?: string };
};

type WeChatMessage = {
  seq?: number;
  message_id?: number;
  from_user_id?: string;
  create_time_ms?: number;
  message_type?: number;
  item_list?: WeChatMessageItem[];
  context_token?: string;
};

type WeChatApiEnvelope = {
  ret?: unknown;
  errcode?: unknown;
  error_code?: unknown;
  errno?: unknown;
  code?: unknown;
  errmsg?: unknown;
  error_msg?: unknown;
  message?: unknown;
  base_resp?: { ret?: unknown; errcode?: unknown; errmsg?: unknown };
};

type GetUpdatesResponse = WeChatApiEnvelope & {
  msgs?: WeChatMessage[];
  get_updates_buf?: string;
  longpolling_timeout_ms?: number;
};

type QrStartResponse = {
  qrcode?: string;
  qrcode_img_content?: string;
};

type QrStatusResponse = {
  status?: string;
  bot_token?: string;
  ilink_bot_id?: string;
  baseurl?: string;
  redirect_host?: string;
};

const QR_REDIRECT_HOST = /^[a-z0-9-]+(\.[a-z0-9-]+)*\.qq\.com$/i;

function nonZero(value: unknown): boolean {
  if (value === undefined || value === null || value === "") return false;
  const number = typeof value === "number" ? value : Number(value);
  return Number.isFinite(number) ? number !== 0 : true;
}

function apiFailure(response: WeChatApiEnvelope): { code: unknown; message: string } | undefined {
  const candidates: Array<[string, unknown]> = [
    ["ret", response.ret],
    ["errcode", response.errcode],
    ["error_code", response.error_code],
    ["errno", response.errno],
    ["code", response.code],
    ["base_resp.ret", response.base_resp?.ret],
    ["base_resp.errcode", response.base_resp?.errcode],
  ];
  const found = candidates.find(([, value]) => nonZero(value));
  if (!found) return undefined;
  const message = String(
    response.errmsg ?? response.error_msg ?? response.message ?? response.base_resp?.errmsg ?? "",
  );
  return { code: found[1], message };
}

function wechatUin(): string {
  return Buffer.from(String(randomBytes(4).readUInt32BE(0)), "utf8").toString("base64");
}

function messageText(message: WeChatMessage): string {
  const parts: string[] = [];
  for (const item of message.item_list ?? []) {
    if (item.type === MESSAGE_ITEM_TEXT && item.text_item?.text) parts.push(item.text_item.text);
  }
  return parts.join("\n").trim();
}

export function createWeChatAdapter(config: Record<string, unknown>, dataDir: string): ChannelAdapter {
  const channelsDir = join(dataDir, "channels");
  const authPath = join(channelsDir, "wechat-auth.json");
  const statePath = join(channelsDir, "wechat-state.json");
  const configuredBaseUrl = configString(config, "baseUrl");
  let botToken = configString(config, "botToken");
  let ilinkBotId = configString(config, "ilinkBotId");
  let baseUrl = (configuredBaseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
  let getUpdatesBuf = configString(config, "getUpdatesBuf") ?? "";
  let handler: InboundHandler | undefined;
  let state: WeChatAdapterState = { status: "stopped" };
  let stopped = false;
  let pollAbort: AbortController | undefined;
  let qrDataUrl: string | undefined;
  let qrExpiresAt: number | undefined;
  let qrPolling = false;
  const contextTokens = new Map<string, string>();
  // Peers come and go; without a cap a long-lived process would keep every
  // context token it has ever seen. Evicting the oldest matches the bounded
  // reply-context maps in the dingtalk and qq adapters.
  const CONTEXT_TOKEN_LIMIT = 500;
  const uin = wechatUin();

  async function loadAuth(): Promise<void> {
    await mkdir(channelsDir, { recursive: true });
    try {
      const parsed = JSON.parse(await readFile(authPath, "utf8")) as Partial<WeChatAuth>;
      if (!botToken && typeof parsed.botToken === "string") botToken = parsed.botToken;
      if (!ilinkBotId && typeof parsed.ilinkBotId === "string") ilinkBotId = parsed.ilinkBotId;
      if (!configuredBaseUrl && parsed.baseUrl) baseUrl = parsed.baseUrl.replace(/\/+$/, "");
    } catch {
      // No saved authorization yet.
    }
    try {
      const parsed = JSON.parse(await readFile(statePath, "utf8")) as { getUpdatesBuf?: string };
      if (!getUpdatesBuf && typeof parsed.getUpdatesBuf === "string") getUpdatesBuf = parsed.getUpdatesBuf;
    } catch {
      // No saved cursor yet.
    }
  }

  async function saveAuth(): Promise<void> {
    if (!botToken || !ilinkBotId) return;
    await mkdir(channelsDir, { recursive: true });
    const auth: WeChatAuth = { botToken, ilinkBotId, baseUrl };
    await writeFile(authPath, `${JSON.stringify(auth, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  }

  async function saveCursor(): Promise<void> {
    await mkdir(channelsDir, { recursive: true });
    await writeFile(statePath, `${JSON.stringify({ getUpdatesBuf }, null, 2)}\n`, "utf8");
  }

  async function expireAuthorization(): Promise<void> {
    state = { status: "error", error: "WeChat authorization expired; reconnect by QR" };
    botToken = undefined;
    ilinkBotId = undefined;
    qrDataUrl = undefined;
    qrExpiresAt = undefined;
    await rm(authPath, { force: true }).catch(() => undefined);
  }

  function headers(): Record<string, string> {
    if (!botToken) throw new Error("WeChat bot token is not available");
    return {
      "content-type": "application/json",
      AuthorizationType: "ilink_bot_token",
      Authorization: `Bearer ${botToken}`,
      "X-WECHAT-UIN": uin,
      "iLink-App-Id": "bot",
      "iLink-App-ClientVersion": ILINK_CLIENT_VERSION,
    };
  }

  function baseInfo(): Record<string, string> {
    return { channel_version: CHANNEL_VERSION, bot_agent: BOT_AGENT };
  }

  async function apiPost<T extends WeChatApiEnvelope>(
    endpoint: string,
    body: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(`${baseUrl}${endpoint}`, {
        method: "POST",
        headers: headers(),
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const text = await response.text();
      if (!response.ok) throw new Error(`WeChat API ${endpoint} HTTP ${response.status}: ${text.slice(0, 200)}`);
      const parsed = JSON.parse(text) as T;
      const failure = apiFailure(parsed);
      if (failure) {
        if (Number(failure.code) === -14) {
          await expireAuthorization();
          throw new Error(state.error);
        }
        throw new Error(`WeChat API ${endpoint} failed: ${String(failure.code)} ${failure.message}`.trim());
      }
      return parsed;
    } finally {
      clearTimeout(timer);
    }
  }

  async function sendText(target: ChannelTarget, text: string): Promise<void> {
    if (!botToken) throw new Error("WeChat is not authorized");
    const contextToken = contextTokens.get(target.chatId);
    if (!contextToken) throw new Error("WeChat cannot reply before receiving a message from this user");
    await apiPost(
      "/ilink/bot/sendmessage",
      {
        msg: {
          to_user_id: target.chatId,
          context_token: contextToken,
          item_list: [{ type: MESSAGE_ITEM_TEXT, text_item: { text } }],
          message_type: MESSAGE_TYPE_BOT,
          message_state: MESSAGE_STATE_FINISHED,
          client_id: String(randomBytes(4).readUInt32BE(0)),
        },
        base_info: baseInfo(),
      },
      30_000,
    );
  }

  async function pollUpdates(): Promise<void> {
    if (!botToken || !ilinkBotId) throw new Error("WeChat authorization is missing");
    while (!stopped) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 90_000);
      pollAbort = controller;
      try {
        const response = await fetch(`${baseUrl}/ilink/bot/getupdates`, {
          method: "POST",
          headers: headers(),
          body: JSON.stringify({ get_updates_buf: getUpdatesBuf, base_info: baseInfo() }),
          signal: controller.signal,
        });
        const text = await response.text();
        if (!response.ok) throw new Error(`WeChat getupdates HTTP ${response.status}: ${text.slice(0, 200)}`);
        const data = JSON.parse(text) as GetUpdatesResponse;
        const failure = apiFailure(data);
        if (failure) {
          if (Number(failure.code) === -14) {
            await expireAuthorization();
            break;
          }
          throw new Error(`WeChat getupdates failed: ${String(failure.code)} ${failure.message}`.trim());
        }
        state = { status: "connected" };
        for (const message of data.msgs ?? []) {
          if (message.message_type === MESSAGE_TYPE_BOT) continue;
          const fromUserId = message.from_user_id;
          const messageId = message.message_id ?? message.seq;
          if (!fromUserId || messageId === undefined) continue;
          const textContent = messageText(message);
          if (!textContent) continue;
          if (message.context_token) {
            contextTokens.set(fromUserId, message.context_token);
            if (contextTokens.size > CONTEXT_TOKEN_LIMIT) {
              const oldest = contextTokens.keys().next();
              if (!oldest.done) contextTokens.delete(oldest.value);
            }
          }
          await handler?.({
            channel: "wechat",
            messageId: String(messageId),
            chatId: fromUserId,
            chatType: "direct",
            senderId: fromUserId,
            text: textContent,
            timestamp: message.create_time_ms ?? Date.now(),
          });
        }
        if (data.get_updates_buf && data.get_updates_buf !== getUpdatesBuf) {
          getUpdatesBuf = data.get_updates_buf;
          await saveCursor();
        }
      } catch (error) {
        if (stopped) break;
        const message = errorMessage(error);
        if (message.includes("authorization expired")) break;
        if (error instanceof Error && error.name === "AbortError") continue;
        state = { status: "error", error: message };
        await new Promise((resolve) => setTimeout(resolve, 3_000));
      } finally {
        clearTimeout(timeout);
        if (pollAbort === controller) pollAbort = undefined;
      }
    }
  }

  async function fetchQr(): Promise<void> {
    const url = `${baseUrl}/ilink/bot/get_bot_qrcode?bot_type=3`;
    let response = await fetch(url, {
      headers: {
        "iLink-App-Id": "bot",
        "iLink-App-ClientVersion": ILINK_CLIENT_VERSION,
      },
    });
    if (response.status === 400 || response.status === 404 || response.status === 405) {
      response = await fetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "iLink-App-Id": "bot",
          "iLink-App-ClientVersion": ILINK_CLIENT_VERSION,
        },
        body: JSON.stringify({ local_token_list: botToken ? [botToken] : [] }),
      });
    }
    if (!response.ok) throw new Error(`WeChat QR request failed: HTTP ${response.status}`);
    const data = (await response.json()) as QrStartResponse;
    if (!data.qrcode || !data.qrcode_img_content) throw new Error("WeChat QR response is incomplete");
    qrDataUrl = await QRCode.toDataURL(data.qrcode_img_content, {
      width: 512,
      margin: 2,
      color: { dark: "#000000", light: "#ffffff" },
    });
    qrExpiresAt = Date.now() + 5 * 60 * 1_000;
    state = { status: "qr_required", qrDataUrl };
    await pollQr(data.qrcode);
  }

  async function pollQr(qrcode: string): Promise<void> {
    if (qrPolling) return;
    qrPolling = true;
    try {
      while (!stopped) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 35_000);
        try {
          const response = await fetch(
            `${baseUrl}/ilink/bot/get_qrcode_status?${new URLSearchParams({ qrcode }).toString()}`,
            {
              signal: controller.signal,
              headers: { "iLink-App-Id": "bot", "iLink-App-ClientVersion": ILINK_CLIENT_VERSION },
            },
          );
          if (!response.ok) throw new Error(`WeChat QR status failed: HTTP ${response.status}`);
          const data = (await response.json()) as QrStatusResponse;
          if (data.status === "scaned_but_redirect" && data.redirect_host) {
            const host = data.redirect_host.trim().toLowerCase();
            if (QR_REDIRECT_HOST.test(host)) baseUrl = `https://${host}`;
          }
          if (data.status === "need_verifycode" || data.status === "verify_code_blocked") {
            state = {
              status: "error",
              error: "WeChat requires a verification code; finish that step in the WeChat app and reconnect",
            };
            return;
          }
          if (data.bot_token && data.ilink_bot_id) {
            botToken = data.bot_token;
            ilinkBotId = data.ilink_bot_id.replace(/[^a-zA-Z0-9@._-]/g, "");
            if (data.baseurl) baseUrl = data.baseurl.replace(/\/+$/, "");
            await saveAuth();
            qrDataUrl = undefined;
            qrExpiresAt = undefined;
            state = { status: "starting" };
            void pollUpdates().catch((error) => {
              state = { status: "error", error: errorMessage(error) };
            });
            return;
          }
          if (data.status === "expired") {
            qrDataUrl = undefined;
            qrExpiresAt = undefined;
            state = { status: "error", error: "WeChat QR code expired; reconnect to get a new code" };
            return;
          }
        } catch (error) {
          if (stopped) return;
          if (!(error instanceof Error && error.name === "AbortError")) {
            state = { status: "error", error: errorMessage(error) };
          }
        } finally {
          clearTimeout(timer);
        }
        if (!stopped && state.status === "qr_required") await new Promise((resolve) => setTimeout(resolve, 1_000));
        if (state.status !== "qr_required") return;
      }
    } finally {
      qrPolling = false;
    }
  }

  return {
    id: "wechat",
    label: "WeChat",

    async start(): Promise<void> {
      if (state.status === "connected" || state.status === "starting" || state.status === "qr_required") return;
      stopped = false;
      await loadAuth();
      if (!botToken || !ilinkBotId) {
        state = { status: "qr_required" };
        void fetchQr().catch((error) => {
          state = { status: "error", error: errorMessage(error) };
        });
        return;
      }
      state = { status: "starting" };
      void pollUpdates().catch((error) => {
        state = { status: "error", error: errorMessage(error) };
      });
    },

    async stop(): Promise<void> {
      stopped = true;
      pollAbort?.abort();
      pollAbort = undefined;
      state = { status: "stopped" };
    },

    sendText,

    onMessage(next: InboundHandler): void {
      handler = next;
    },

    status(): { status: ChannelRuntimeStatus; error?: string; qrDataUrl?: string } {
      return { ...state, ...(qrDataUrl ? { qrDataUrl } : {}) };
    },

    async getQr(): Promise<{ dataUrl: string; expiresAt?: number } | undefined> {
      if (!qrDataUrl) return undefined;
      return { dataUrl: qrDataUrl, ...(qrExpiresAt ? { expiresAt: qrExpiresAt } : {}) };
    },

    probe: () =>
      runProbe(async () => {
        await loadAuth();
        if (!botToken) return { ok: false, error: "Bot token is missing; finish QR onboarding first" };
        if (!ilinkBotId) return { ok: false, error: "iLink Bot ID is missing; finish QR onboarding first" };
        return { ok: true, identity: ilinkBotId };
      }),
  };
}
