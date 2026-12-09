import type { Context } from "@earendil-works/chord/context";
import type { DocumentReader } from "@earendil-works/pi-durable";
import { BotBindingsDoc, BotGroupBindingsDoc } from "../docs.ts";
import type { MemoryScope, MemoryViewer } from "./types.ts";

/**
 * Who is speaking in a conversation right now.
 *
 * A turn's identity is not just the conversation: in a group chat the bot that
 * answers is one member of a roster, and that bot's private memory must not be
 * visible to the others. The binding is read at each turn, so a switch applies
 * on the next message without reopening the shard.
 *
 * Any read failure degrades to "account memories only" rather than to a wider
 * view: a missing document must not expose another bot's private facts.
 */
export async function resolveMemoryViewer(
  conversationId: string,
  read: DocumentReader,
  context: Context,
): Promise<MemoryViewer> {
  const viewer: MemoryViewer = { conversationId };
  try {
    const botBindings = await read.snapshot(BotBindingsDoc, context);
    const bot = botBindings?.items.find((item) => item.conversationId === conversationId);
    if (bot) viewer.botId = bot.botId;
  } catch {
    // Narrow, not wide: the caller still sees account memory and its own chat.
  }
  try {
    const groupBindings = await read.snapshot(BotGroupBindingsDoc, context);
    const group = groupBindings?.items.find((item) => item.conversationId === conversationId);
    if (group) viewer.groupId = group.groupId;
  } catch {
    // Same rule.
  }
  return viewer;
}

export type ResolvedWrite = {
  scope: MemoryScope;
  /** True when the requested scope had no owner here and was widened to `account`. */
  narrowed: boolean;
  conversationId?: string;
  botId?: string;
  groupId?: string;
};

/**
 * Which scope a new memory can actually be written under, and who owns it.
 *
 * Writing a `bot` memory in a conversation with no bot bound would create an
 * item nobody can see — including the writer on its next turn. Widening to
 * `account` is the only outcome that keeps the memory reachable, and the caller
 * reports the scope it actually used so the user is not misled.
 */
export function resolveWriteScope(requested: string | undefined, viewer: MemoryViewer): ResolvedWrite {
  const wanted: MemoryScope =
    requested === "group" || requested === "bot" || requested === "conversation" ? requested : "account";
  if (wanted === "conversation") {
    return viewer.conversationId === undefined
      ? { scope: "account", narrowed: true }
      : { scope: "conversation", narrowed: false, conversationId: viewer.conversationId };
  }
  if (wanted === "bot") {
    return viewer.botId === undefined
      ? { scope: "account", narrowed: true }
      : { scope: "bot", narrowed: false, botId: viewer.botId };
  }
  if (wanted === "group") {
    return viewer.groupId === undefined
      ? { scope: "account", narrowed: true }
      : { scope: "group", narrowed: false, groupId: viewer.groupId };
  }
  return { scope: "account", narrowed: false };
}