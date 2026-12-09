import { defineExtension, defineTool, section } from "@earendil-works/pi-durable";
import { arr, obj, opt, str } from "@earendil-works/pi-schema";
import type { Context } from "@earendil-works/chord/context";
import { BotBindingsDoc, BotsDoc } from "../docs.ts";
import type { HandoffService } from "../handoffs/service.ts";

/**
 * The delegation tool.
 *
 * A bot calls it to hand a subtask to another bot in this account. The request
 * goes into the receiver's own durable session (its persona, its history, its
 * model), and the caller waits for the answer. Text in a message never routes
 * another bot — only this tool does, so a model cannot start a free-for-all
 * between bots by writing `@Atlas` in prose.
 */

export function createAskBotExtension(handoffs: HandoffService) {
  return defineExtension({
    name: "nova-ask-bot",
    sections: [
      section("delegation", () => {
        return [
          "You may hand a subtask to another bot in this account with the ask_bot tool.",
          "Give the receiver's name, the instruction, and what you expect back.",
          "The receiver answers from its own session; you get a summary and evidence, not its transcript.",
          "Only read-only work is delegated by default; name specific tools only when the task needs them.",
          "Do not put another bot's name in plain text to address it — that does nothing. Use ask_bot.",
        ].join("\n");
      }),
    ],
    tools: [
      defineTool({
        name: "ask_bot",
        description:
          "Hand a subtask to another bot in this account and wait for its answer. Use it when the task belongs to a specialist; keep the instruction self-contained.",
        parameters: obj({
          bot: str({ description: "Name of the bot to ask, exactly as named in this account." }),
          instruction: str({ description: "The self-contained task for the other bot." }),
          expected: opt(str({ description: "What you expect back, so the receiver knows the shape of the answer." })),
          tools: opt(arr(str({ description: "One extra tool the receiver may use, such as write_file." }))),
        }),
        // A delegation has side effects in another session; a restart must not
        // rerun it and double-submit the same subtask. The audit row is settled
        // by the handoff reconciler instead.
        replay: "unsafe",
        execute: async (args, api, context) => {
          const binding = await botBindingOf(api, context);
          if (!binding) {
            return errorResult("This conversation is not bound to a bot, so it cannot delegate.");
          }
          if (!binding.delegate) {
            return errorResult("This bot does not have delegation enabled. Enable it in its profile first.");
          }
          const fromBotId = binding.botId;
          try {
            const result = await handoffs.ask({
              fromBotId,
              fromConversationId: Number(api.conversationId),
              receiverName: args.bot,
              instruction: args.instruction,
              expectedOutput: args.expected,
              tools: args.tools,
              callerRunId: String(api.taskId),
            });
            const body =
              result.status === "done"
                ? [
                    `ask_bot → ${args.bot}: ${result.summary}`,
                    result.evidence ? `Evidence: ${result.evidence}` : "",
                    result.answerEntryId ? `Answer entry: ${result.answerEntryId}` : "",
                  ].filter((line) => line.length > 0).join("\n")
                : `ask_bot → ${args.bot}: ${result.status}${result.error ? ` — ${result.error}` : ""}`;
            return {
              output: [{ type: "text", text: body }],
              details: {
                status: result.status,
                ...(result.totalTokens !== undefined ? { totalTokens: result.totalTokens } : {}),
              },
            };
          } catch (error) {
            return errorResult(error instanceof Error ? error.message : String(error));
          }
        },
      }),
    ],
  });
}

function errorResult(message: string) {
  return { output: [{ type: "text" as const, text: message }], isError: true };
}

/** The subset of the tool API this helper needs: a conversation id and a commit. */
type ExecApi = {
  conversationId: number;
  commit<T>(
    change: (tx: {
      doc(token: typeof BotBindingsDoc): Promise<{ items: Array<{ conversationId: string; botId: string }> }>;
      doc(token: typeof BotsDoc): Promise<{ items: Array<{ id: string; delegate?: boolean }> }>;
    }) => T | Promise<T>,
    context: Context,
  ): Promise<T>;
};

/**
 * The bot bound to the calling conversation, when there is one.
 *
 * Reading the binding here (rather than trusting a handoff row) is what enforces
 * "only a bot with delegation enabled may ask": the conversation's own binding is
 * the authority, and a conversation without one falls back to the account persona
 * and cannot delegate at all.
 */
async function botBindingOf(api: ExecApi, context: Context): Promise<{ botId: string; delegate: boolean } | undefined> {
  try {
    const binding = await api.commit(
      async (tx) => {
        const bindings = await tx.doc(BotBindingsDoc);
        const item = bindings.items.find((candidate) => candidate.conversationId === String(api.conversationId));
        if (!item) return undefined;
        // The binding says who speaks; the bot says whether speaking includes
        // delegation. Keeping those two facts apart is why a deleted bot cannot
        // inherit its old binding's authority.
        const bots = await tx.doc(BotsDoc);
        const bot = bots.items.find((candidate) => candidate.id === item.botId);
        return bot ? { botId: bot.id, delegate: bot.delegate === true } : undefined;
      },
      context,
    );
    return binding ? { botId: binding.botId, delegate: binding.delegate } : undefined;
  } catch (error) {
    console.warn(`[nova] ask_bot binding read failed: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}
