import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import makeWASocket, {
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
  type WASocket,
  useMultiFileAuthState,
} from "baileys";
import QRCode from "qrcode";
import type { ChannelAdapter, ChannelRuntimeStatus, ChannelTarget, InboundHandler } from "./types.ts";
import { errorMessage } from "./util.ts";

type WhatsAppAdapterState = {
  status: ChannelRuntimeStatus;
  error?: string;
  qrDataUrl?: string;
};

type SilentLogger = {
  level: string;
  child(record: Record<string, unknown>): SilentLogger;
  trace(record: unknown, message?: string): void;
  debug(record: unknown, message?: string): void;
  info(record: unknown, message?: string): void;
  warn(record: unknown, message?: string): void;
  error(record: unknown, message?: string): void;
};

const silentLogger: SilentLogger = {
  level: "silent",
  child: () => silentLogger,
  trace: () => undefined,
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

export function createWhatsAppAdapter(_config: Record<string, unknown>, dataDir: string): ChannelAdapter {
  const authDir = join(dataDir, "channels", "whatsapp-auth");
  let handler: InboundHandler | undefined;
  let state: WhatsAppAdapterState = { status: "stopped" };
  let socket: WASocket | undefined;
  let qrDataUrl: string | undefined;
  let qrExpiresAt: number | undefined;
  let stopped = false;
  let reconnectTimer: NodeJS.Timeout | undefined;
  let reconnectAttempts = 0;

  async function connectSocket(): Promise<void> {
    if (stopped) return;
    await mkdir(authDir, { recursive: true });
    const { state: authState, saveCreds } = await useMultiFileAuthState(authDir);
    const versionInfo = await fetchLatestBaileysVersion().catch(() => undefined);
    const sock = makeWASocket({
      auth: authState,
      ...(versionInfo ? { version: versionInfo.version } : {}),
      printQRInTerminal: false,
      // A stable per-install browser identity looks less like a scraper than
      // the default hard-coded macOS/Chrome string shared by every Baileys app.
      browser: Browsers.ubuntu("Chrome"),
      markOnlineOnConnect: false,
      syncFullHistory: false,
      logger: silentLogger,
    });
    socket = sock;
    sock.ev.on("creds.update", saveCreds);
    sock.ev.on("connection.update", (update) => {
      if (update.qr) {
        qrExpiresAt = Date.now() + 60_000;
        void QRCode.toDataURL(update.qr, {
          width: 512,
          margin: 2,
          color: { dark: "#000000", light: "#ffffff" },
        })
          .then((dataUrl) => {
            qrDataUrl = dataUrl;
            state = { status: "qr_required", qrDataUrl };
          })
          .catch((error) => {
            state = { status: "error", error: errorMessage(error) };
          });
      }
      if (update.connection === "open") {
        qrDataUrl = undefined;
        qrExpiresAt = undefined;
        reconnectAttempts = 0;
        state = { status: "connected" };
      }
      if (update.connection === "close") {
        const statusCode = (update.lastDisconnect?.error as { output?: { statusCode?: number } } | undefined)?.output
          ?.statusCode;
        if (statusCode === DisconnectReason.loggedOut) {
          state = { status: "error", error: "WhatsApp logged out; reconnect by QR" };
          qrDataUrl = undefined;
          return;
        }
        state = { status: "starting" };
        if (!stopped && !reconnectTimer) {
          // Fixed 3s retries hammer the server and look like a bot. Back off
          // exponentially with jitter, capped at a minute.
          reconnectAttempts += 1;
          const delay = Math.min(60_000, 1_000 * 2 ** Math.min(reconnectAttempts, 6)) * (0.8 + Math.random() * 0.4);
          reconnectTimer = setTimeout(() => {
            reconnectTimer = undefined;
            void connectSocket().catch((error) => {
              state = { status: "error", error: errorMessage(error) };
            });
          }, delay);
        }
      }
    });
    sock.ev.on("messages.upsert", (event) => {
      // History sync arrives as type "append"; replaying it as live inbound
      // messages makes the bot answer days-old chat on every reconnect.
      if (event.type !== "notify") return;
      for (const message of event.messages) {
        if (message.key.fromMe) continue;
        const jid = message.key.remoteJid;
        const messageId = message.key.id;
        if (!jid || !messageId || !message.message) continue;
        const chatType = jid.endsWith("@s.whatsapp.net")
          ? "direct"
          : jid.endsWith("@g.us")
            ? "group"
            : undefined;
        if (!chatType) continue;
        const text =
          message.message.conversation ??
          message.message.extendedTextMessage?.text ??
          "";
        if (!text.trim()) continue;
        const rawTimestamp = message.messageTimestamp;
        const seconds =
          typeof rawTimestamp === "number"
            ? rawTimestamp
            : rawTimestamp
              ? Number(rawTimestamp.toString())
              : undefined;
        const senderId = jid.endsWith("@g.us") ? (message.key.participant ?? jid) : jid;
        void handler?.({
          channel: "whatsapp",
          messageId,
          chatId: jid,
          chatType,
          senderId,
          ...(message.pushName ? { senderName: message.pushName } : {}),
          text: text.trim(),
          timestamp: seconds && Number.isFinite(seconds) ? seconds * 1_000 : Date.now(),
        }).catch(() => undefined);
      }
    });
  }

  return {
    id: "whatsapp",
    label: "WhatsApp",

    async start(): Promise<void> {
      if (state.status === "connected" || state.status === "starting" || state.status === "qr_required") return;
      stopped = false;
      state = { status: "starting" };
      await connectSocket();
    },

    async stop(): Promise<void> {
      stopped = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
      const active = socket;
      socket = undefined;
      if (active) await active.end(undefined).catch(() => undefined);
      qrDataUrl = undefined;
      qrExpiresAt = undefined;
      state = { status: "stopped" };
    },

    async sendText(target: ChannelTarget, text: string): Promise<void> {
      if (!socket) throw new Error("WhatsApp is not connected");
      await socket.sendMessage(target.chatId, { text });
    },

    async setTyping(target: ChannelTarget, typing: boolean): Promise<void> {
      if (!socket) return;
      await socket.sendPresenceUpdate(typing ? "composing" : "paused", target.chatId);
    },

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
  };
}
