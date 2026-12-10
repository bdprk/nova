import { defineExtension, hook, ToolTask } from "@earendil-works/pi-durable";
import type { PolicyContext, PolicyDecision, PolicyEngine } from "../policy/engine.ts";

/**
 * A tool result is copied into the next model request, so an unbounded result
 * is both a cost and a context problem: one `run_command` that prints a
 * minified bundle can evict the conversation it was answering. The per-tool
 * code paths already cap what they produce, but MCP servers and skills are
 * third-party code, so the cap is enforced once here as well.
 */
export const MAX_RESULT_CHARS = 24_000;

const PATH_TOOLS = new Set(["read_file", "write_file", "edit_file", "list_files", "search_files"]);

/**
 * Tools that ask the user themselves through `approvalGate()`.
 *
 * A hook cannot park a call (it has no document writer), so `ask` is only
 * honoured by the tool that owns the call. Everything else is blocked instead
 * of being silently allowed: an "ask" rule that does nothing is worse than one
 * that says so.
 */
const SELF_GATED = new Set(["write_file", "edit_file", "run_command", "delete_skill", "browser_open", "document_convert"]);

function stringArg(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * Maps a tool call onto the fields policy rules can match.
 *
 * Only documented argument names are read. A tool that passes its path under
 * another key simply has no `path`, so a path rule cannot match it by accident
 * and silently allow something the rule meant to cover.
 */
export function policyContextFor(call: { name: string; arguments: Record<string, unknown> }): PolicyContext {
  const args = call.arguments;
  const context: PolicyContext = { tool: call.name, args };
  if (PATH_TOOLS.has(call.name)) {
    const path = stringArg(args, "path");
    if (path !== undefined) context.path = path;
  }
  const url = stringArg(args, "url");
  if (url !== undefined) context.url = url;
  const command = stringArg(args, "command");
  if (command !== undefined) context.command = command;
  const channel = stringArg(args, "channel");
  if (channel !== undefined) context.channel = channel;
  return context;
}

/**
 * Resolves a decision to the action that actually applies.
 *
 * `evaluate()` reports `"default"` when no rule matched, so the caller has to
 * fold in `defaultAction` before acting; treating `"default"` as "allow" would
 * quietly turn every `defaultAction: "deny"` policy into a no-op.
 */
export function effectiveAction(decision: PolicyDecision, defaultAction: "allow" | "ask" | "deny"): "allow" | "ask" | "deny" {
  return decision.action === "default" ? defaultAction : decision.action;
}

export function blockMessage(tool: string, decision: PolicyDecision): string {
  const reason = decision.reason ? `: ${decision.reason}` : ".";
  const rule = decision.ruleId ? ` (rule "${decision.ruleId}")` : "";
  return `Tool "${tool}" is denied by policy${rule}${reason}`;
}

export function askMessage(tool: string, decision: PolicyDecision): string {
  const rule = decision.ruleId ? ` (rule "${decision.ruleId}")` : "";
  return [
    `Tool "${tool}" requires approval${rule}, but this tool has no interactive approval step.`,
    "Ask the user to perform it, or change that rule to allow in Settings → Policy.",
  ].join(" ");
}

type TextPart = { type: "text"; text: string };
type ContentPart = TextPart | { type: string };

function isTextPart(part: ContentPart): part is TextPart {
  return part.type === "text" && typeof (part as { text?: unknown }).text === "string";
}

/**
 * Caps the text a result carries, leaving images alone and telling the model
 * that it is reading a prefix rather than the whole output.
 */
export function limitResultContent<T extends { output?: readonly ContentPart[] }>(
  result: T,
  maxChars = MAX_RESULT_CHARS,
): T {
  const output = result.output;
  if (!output || output.length === 0) return result;

  let remaining = maxChars;
  let dropped = false;
  const limited: ContentPart[] = [];
  for (const part of output) {
    if (!isTextPart(part)) {
      limited.push(part);
      continue;
    }
    if (remaining <= 0) {
      dropped = true;
      continue;
    }
    if (part.text.length <= remaining) {
      remaining -= part.text.length;
      limited.push(part);
      continue;
    }
    limited.push({
      type: "text",
      text: `${part.text.slice(0, remaining)}\n... [truncated at ${maxChars} characters]`,
    });
    remaining = 0;
    dropped = true;
  }
  if (!dropped) return result;
  return { ...result, output: limited };
}

export type GuardOptions = {
  readonly maxResultChars?: number;
  /**
   * The tool grant of a delegated task running in this conversation.
   *
   * Undefined means the turn is a normal chat and policy alone applies. When a
   * grant is returned it is a hard boundary: a delegated receiver may use only
   * those tools, whatever the account policy would allow it otherwise.
   */
  readonly handoffGrant?: (conversationId: number) => string[] | undefined;
};

export function createGuardExtension(policy: PolicyEngine, options: GuardOptions = {}) {
  const maxResultChars = options.maxResultChars ?? MAX_RESULT_CHARS;
  return defineExtension({
    name: "nova-guard",
    hooks: [
      hook(ToolTask, {
        beforeTool: (call, api) => {
          let decision: PolicyDecision;
          try {
            decision = policy.evaluate(policyContextFor(call));
          } catch (error) {
            // A broken rule must fail closed: the alternative is running a
            // tool the operator asked to be stopped.
            return { block: `Tool "${call.name}" blocked: policy evaluation failed: ${error instanceof Error ? error.message : String(error)}` };
          }
          const action = effectiveAction(decision, policy.getConfig().defaultAction);
          if (action === "deny") {
            return { block: blockMessage(call.name, decision) };
          }
          if (action === "ask" && !SELF_GATED.has(call.name)) {
            return { block: askMessage(call.name, decision) };
          }
          const grant = options.handoffGrant && api
            ? options.handoffGrant(Number(api.conversationId))
            : undefined;
          if (grant && !grant.includes(call.name)) {
            return {
              block: `Tool "${call.name}" is outside this delegated task's grant (${grant.join(", ")}). Ask the caller for it first.`,
            };
          }
          return undefined;
        },
        afterTool: (_call, result) => limitResultContent(result, maxResultChars),
      }),
    ],
  });
}
