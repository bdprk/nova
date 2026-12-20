import type { Context } from "@earendil-works/chord/context";
import type { ConversationId, Harness, Tx } from "@earendil-works/pi-durable";
import type { AgentModelSetup } from "../models.ts";
import { assertModel } from "../models.ts";

/** Unknown models are a user input error, not a server fault. */
function assertBotModel(setup: AgentModelSetup, provider: string, modelId: string): void {
  try { assertModel(setup, provider, modelId); }
  catch (error) { throw new HttpError(400, error instanceof Error ? error.message : String(error)); }
}
import {
  BotBindingsDoc,
  BotGroupBindingsDoc,
  BotGroupsDoc,
  BotsDoc,
  type BotGroupItem,
  type BotItem,
} from "../docs.ts";
import { applyBotInput, defaultBot, MAX_BOTS, newBot, readBotInput } from "../bots/store.ts";
import { applyGroupInput, newGroup, MAX_GROUPS, readGroupInput, routeMention } from "../bots/group-store.ts";
import type { EventLog } from "../observability/event-log.ts";
import type { PersonaRef } from "../persona/store.ts";
import { HttpError } from "../http.ts";
import { NotFoundError } from "../errors.ts";

/**
 * What the bot service needs from the host.
 *
 * Kept as a narrow port instead of passing the whole `AgentHost`: a bot method
 * needs the Session, the persona, the model catalog and two side effects
 * (configure a conversation, log an event). Naming them here means moving this
 * code out of `host.ts` did not change what it can reach.
 */
export type BotServicePort = {
  readonly harness: Harness;
  readonly context: Context;
  readonly events: EventLog;
  readonly setup: AgentModelSetup;
  /** Re-read on each access: the persona is replaced in place when the user saves it. */
  readonly persona: PersonaRef;
  /** Applies a bot's model to one conversation. */
  configure(conversationId: string, change: { provider?: string; modelId?: string }): Promise<void>;
  /** Resolves a conversation id, throwing when it does not exist. */
  requireConversation(conversationId: string): Promise<{ id: ConversationId }>;
  /** Creates the group's shared deliverable folder under the workspace. */
  ensureGroupWorkspace?(groupId: string): Promise<void>;
};

/**
 * Everything about named bots and the groups that route between them.
 *
 * This is the part of the product the multi-bot roadmap extends, so it lives in
 * its own file: a new bot capability changes this module and a route, not the
 * host's whole surface.
 */
export class BotService {
  constructor(private readonly port: BotServicePort) {}

  // ---- bots ----------------------------------------------------------------

  /**
   * Every assistant this account can talk to.
   *
   * The implicit default bot is always first and is synthesised from the account
   * persona, so an install that never created a bot still shows one in the
   * picker instead of an empty list.
   */
  async bots(): Promise<BotItem[]> {
    const state = await this.port.harness.snapshot(BotsDoc, this.port.context);
    const items = [...(state?.items ?? [])].sort((a, b) => a.createdAt - b.createdAt);
    return [defaultBot(this.port.persona.instructions), ...items];
  }

  async requireBot(id: string): Promise<BotItem | undefined> {
    const state = await this.port.harness.snapshot(BotsDoc, this.port.context);
    return state?.items.find((item) => item.id === id);
  }

  async createBot(body: Record<string, unknown>): Promise<BotItem> {
    const input = readBotInput(body);
    if (input.provider && input.modelId) assertBotModel(this.port.setup, input.provider, input.modelId);
    let created: BotItem | undefined;
    await this.port.harness.commit(async (tx) => {
      const doc = await tx.doc(BotsDoc);
      if (doc.items.length >= MAX_BOTS) throw new HttpError(400, `At most ${MAX_BOTS} bots are allowed`);
      const bot = newBot(input);
      doc.items.push(bot);
      created = { ...bot };
    }, this.port.context);
    if (!created) throw new Error("Bot was not created");
    this.port.events.log("bot.created", { botId: created.id, name: created.name });
    return created;
  }

  async updateBot(rawId: string, body: Record<string, unknown>): Promise<BotItem> {
    const input = readBotInput(body);
    if (input.provider && input.modelId) assertBotModel(this.port.setup, input.provider, input.modelId);
    let updated: BotItem | undefined;
    await this.port.harness.commit(async (tx) => {
      const doc = await tx.doc(BotsDoc);
      const bot = doc.items.find((item) => item.id === rawId);
      if (!bot) throw new NotFoundError("Unknown bot");
      applyBotInput(bot, input);
      updated = { ...bot };
    }, this.port.context);
    if (!updated) throw new Error("Bot was not updated");
    this.port.events.log("bot.updated", { botId: rawId });
    return updated;
  }

  /**
   * Deletes a bot and unbinds every conversation that pointed at it.
   *
   * Unbinding matters: a stale binding would silently fall back to the default
   * persona, which looks like "my bot turned into nova" rather than an error.
   * Group rosters are repaired in the same commit: a deleted member is dropped,
   * a group left with no members is deleted along with its bindings, and a
   * group whose default speaker disappeared falls back to its first member.
   */
  async deleteBot(rawId: string): Promise<void> {
    await this.port.harness.commit(async (tx) => {
      const doc = await tx.doc(BotsDoc);
      const index = doc.items.findIndex((item) => item.id === rawId);
      if (index < 0) throw new NotFoundError("Unknown bot");
      doc.items.splice(index, 1);
      const bindings = await tx.doc(BotBindingsDoc);
      bindings.items = bindings.items.filter((item) => item.botId !== rawId);

      const groups = await tx.doc(BotGroupsDoc);
      const emptied = new Set<string>();
      groups.items = groups.items.filter((group) => {
        if (!group.botIds.includes(rawId)) return true;
        group.botIds = group.botIds.filter((id) => id !== rawId);
        if (group.botIds.length === 0) {
          emptied.add(group.id);
          return false;
        }
        if (group.defaultBotId === rawId) group.defaultBotId = group.botIds[0];
        return true;
      });
      if (emptied.size > 0) {
        const groupBindings = await tx.doc(BotGroupBindingsDoc);
        groupBindings.items = groupBindings.items.filter((item) => !emptied.has(item.groupId));
      }
    }, this.port.context);
    this.port.events.log("bot.deleted", { botId: rawId });
  }

  /** The bot bound to a conversation, or `undefined` when it uses the persona. */
  async conversationBot(rawId: string): Promise<BotItem | undefined> {
    const state = await this.port.harness.snapshot(BotBindingsDoc, this.port.context);
    const binding = state?.items.find((item) => item.conversationId === String(rawId));
    if (!binding) return undefined;
    return this.requireBot(binding.botId);
  }

  /**
   * Binds a conversation to a bot, or clears the binding.
   *
   * A bot with its own model also reconfigures the conversation, so picking a
   * "fast" specialist actually runs on the model it advertises. Binding a bot
   * clears a group binding: the two are mutually exclusive, and leaving both
   * would make the next turn's identity ambiguous.
   */
  async bindConversationBot(rawId: string, botId: string | undefined): Promise<void> {
    await this.port.requireConversation(rawId);
    // The default assistant is synthesised from the persona rather than
    // stored, so selecting it means "clear the binding".
    if (botId === "default") botId = undefined;
    let bot: BotItem | undefined;
    if (botId) {
      bot = await this.requireBot(botId);
      if (!bot) throw new NotFoundError("Unknown bot");
    }
    await this.port.harness.commit(async (tx) => {
      const groups = await tx.doc(BotGroupBindingsDoc);
      groups.items = groups.items.filter((item) => item.conversationId !== String(rawId));
      const doc = await tx.doc(BotBindingsDoc);
      doc.items = doc.items.filter((item) => item.conversationId !== String(rawId));
      if (bot) doc.items.push({ conversationId: String(rawId), botId: bot.id, updatedAt: Date.now() });
    }, this.port.context);
    if (bot?.provider && bot.modelId) {
      await this.port.configure(rawId, { provider: bot.provider, modelId: bot.modelId });
    }
    this.port.events.log("bot.bound", { conversationId: String(rawId), botId: bot?.id ?? null });
  }

  /** Clears a bot binding without touching the group binding. */
  private async setSpeaker(rawId: string, botId: string): Promise<void> {
    let bot: BotItem | undefined;
    if (botId !== "default") {
      bot = await this.requireBot(botId);
      if (!bot) throw new NotFoundError("Unknown bot");
    }
    await this.port.harness.commit(async (tx) => {
      const doc = await tx.doc(BotBindingsDoc);
      doc.items = doc.items.filter((item) => item.conversationId !== String(rawId));
      if (bot) doc.items.push({ conversationId: String(rawId), botId: bot.id, updatedAt: Date.now() });
    }, this.port.context);
    if (bot?.provider && bot.modelId) {
      await this.port.configure(rawId, { provider: bot.provider, modelId: bot.modelId });
    }
  }

  // ---- groups --------------------------------------------------------------

  async groups(): Promise<BotGroupItem[]> {
    const state = await this.port.harness.snapshot(BotGroupsDoc, this.port.context);
    return [...(state?.items ?? [])].sort((a, b) => a.createdAt - b.createdAt);
  }

  async requireGroup(id: string): Promise<BotGroupItem | undefined> {
    const state = await this.port.harness.snapshot(BotGroupsDoc, this.port.context);
    return state?.items.find((item) => item.id === id);
  }

  /** Rejects a roster that names a bot this account does not own. */
  private async validateMembers(botIds: string[]): Promise<void> {
    const state = await this.port.harness.snapshot(BotsDoc, this.port.context);
    const owned = new Set((state?.items ?? []).map((item) => item.id));
    for (const id of botIds) {
      if (!owned.has(id)) throw new HttpError(400, "a group may only contain this account's bots");
    }
  }

  async createGroup(body: Record<string, unknown>): Promise<BotGroupItem> {
    const input = readGroupInput(body);
    await this.validateMembers(input.botIds);
    let created: BotGroupItem | undefined;
    await this.port.harness.commit(async (tx) => {
      const doc = await tx.doc(BotGroupsDoc);
      if (doc.items.length >= MAX_GROUPS) throw new HttpError(400, `At most ${MAX_GROUPS} groups are allowed`);
      const group = newGroup(input);
      doc.items.push(group);
      created = { ...group, botIds: [...group.botIds] };
    }, this.port.context);
    if (!created) throw new Error("Group was not created");
    this.port.events.log("group.created", { groupId: created.id, name: created.name });
    return created;
  }

  async updateGroup(rawId: string, body: Record<string, unknown>): Promise<BotGroupItem> {
    const input = readGroupInput(body);
    await this.validateMembers(input.botIds);
    let updated: BotGroupItem | undefined;
    await this.port.harness.commit(async (tx) => {
      const doc = await tx.doc(BotGroupsDoc);
      const group = doc.items.find((item) => item.id === rawId);
      if (!group) throw new NotFoundError("Unknown group");
      applyGroupInput(group, input);
      updated = { ...group, botIds: [...group.botIds] };
    }, this.port.context);
    if (!updated) throw new Error("Group was not updated");
    this.port.events.log("group.updated", { groupId: rawId });
    return updated;
  }

  /** Deleting a group unbinds every conversation that used it, like a bot. */
  async deleteGroup(rawId: string): Promise<void> {
    await this.port.harness.commit(async (tx) => {
      const doc = await tx.doc(BotGroupsDoc);
      const index = doc.items.findIndex((item) => item.id === rawId);
      if (index < 0) throw new NotFoundError("Unknown group");
      doc.items.splice(index, 1);
      const bindings = await tx.doc(BotGroupBindingsDoc);
      bindings.items = bindings.items.filter((item) => item.groupId !== rawId);
    }, this.port.context);
    this.port.events.log("group.deleted", { groupId: rawId });
  }

  async conversationGroup(rawId: string): Promise<BotGroupItem | undefined> {
    const state = await this.port.harness.snapshot(BotGroupBindingsDoc, this.port.context);
    const binding = state?.items.find((item) => item.conversationId === String(rawId));
    if (!binding) return undefined;
    return this.requireGroup(binding.groupId);
  }

  /**
   * Resolves a channel's stored `agentId` ("bot:<id>" or "group:<id>").
   *
   * Returns `undefined` for a stale id rather than throwing: the channel keeps
   * receiving, it just falls back to the default assistant, which is a better
   * failure mode than a bot that silently stops answering.
   */
  async resolveChannelAgent(agentId: string): Promise<{ kind: "bot" | "group"; id: string; name: string } | undefined> {
    const separator = agentId.indexOf(":");
    const kind = agentId.slice(0, separator);
    const id = agentId.slice(separator + 1);
    if (separator <= 0 || id.length === 0) return undefined;
    if (kind === "bot") {
      const bot = await this.requireBot(id);
      return bot ? { kind: "bot", id: bot.id, name: bot.name } : undefined;
    }
    if (kind === "group") {
      const group = await this.requireGroup(id);
      return group ? { kind: "group", id: group.id, name: group.name } : undefined;
    }
    return undefined;
  }

  /** Applies a resolved channel agent to that channel's own conversation. */
  async applyChannelAgent(
    conversationId: string,
    agent: { kind: "bot" | "group"; id: string },
  ): Promise<void> {
    if (agent.kind === "group") await this.bindConversationGroup(conversationId, agent.id);
    else await this.bindConversationBot(conversationId, agent.id);
  }

  /**
   * Binds a conversation to a group and makes its current speaker the default.
   *
   * A group and a single bot are mutually exclusive bindings: the group owns
   * the roster, and the bot binding becomes the *active speaker*. Writing both
   * in one commit keeps a half-bound conversation from existing.
   */
  async bindConversationGroup(rawId: string, groupId: string | undefined): Promise<void> {
    await this.port.requireConversation(rawId);
    let group: BotGroupItem | undefined;
    if (groupId) {
      group = await this.requireGroup(groupId);
      if (!group) throw new NotFoundError("Unknown group");
    }
    await this.port.harness.commit(async (tx) => {
      const groups = await tx.doc(BotGroupBindingsDoc);
      groups.items = groups.items.filter((item) => item.conversationId !== String(rawId));
      if (group) groups.items.push({ conversationId: String(rawId), groupId: group.id, updatedAt: Date.now() });
      if (!group) return;
      const bots = await tx.doc(BotBindingsDoc);
      bots.items = bots.items.filter((item) => item.conversationId !== String(rawId));
      bots.items.push({ conversationId: String(rawId), botId: group.defaultBotId, updatedAt: Date.now() });
    }, this.port.context);
    if (group) {
      await this.port.ensureGroupWorkspace?.(group.id);
      const bot = await this.requireBot(group.defaultBotId);
      if (bot?.provider && bot.modelId) {
        await this.port.configure(rawId, { provider: bot.provider, modelId: bot.modelId });
      }
    }
    this.port.events.log("group.bound", { conversationId: String(rawId), groupId: group?.id ?? null });
  }

  /**
   * Routes a leading `@name` to a member before the turn starts.
   *
   * Returns the text the agent should actually receive. A mention hands the
   * floor to that member for this turn; a message without one goes back to the
   * group's default speaker (the host), not to whoever spoke last — otherwise
   * the person would have to mention the host after every delegated task just
   * to get an answer. The active speaker is persisted for the summary/topbar.
   */
  async routeGroupMessage(rawId: string, text: string): Promise<string> {
    const group = await this.conversationGroup(rawId);
    if (!group) return text;
    const state = await this.port.harness.snapshot(BotsDoc, this.port.context);
    const members = (state?.items ?? [])
      .filter((item) => group.botIds.includes(item.id))
      .map((item) => ({ id: item.id, name: item.name }));
    const routed = routeMention(text, members);
    if (routed) {
      await this.setSpeaker(rawId, routed.botId);
      return routed.text;
    }
    // No mention: return to the host if a mention moved the floor earlier.
    const current = await this.conversationBot(rawId);
    if ((current?.id ?? "default") !== group.defaultBotId) {
      await this.setSpeaker(rawId, group.defaultBotId);
    }
    return text;
  }
}

/** Re-exported so a caller importing the service does not also import two doc tokens. */
export type { Tx };