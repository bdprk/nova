import { createHash, randomUUID } from "node:crypto";
import {
  defineSignal,
  type JsonObject,
  type ToolExecutionApi,
} from "@earendil-works/pi-durable";
import { bool, obj } from "@earendil-works/pi-schema";
import type { Context } from "@earendil-works/chord/context";
import { ApprovalsDoc } from "../docs.ts";

export const ApprovalDecision = defineSignal({
  name: "nova.approval",
  version: 1,
  schema: obj({ allow: bool() }),
});

export type ApprovalGate =
  | { readonly kind: "allowed" }
  | { readonly kind: "denied" | "expired"; readonly message: string }
  | { readonly kind: "park"; readonly park: { kind: "sleep"; signals: unknown[]; until: number; checkpoint: { approvalId: string } } };

function canonicalizeJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeJson);
  if (value && typeof value === "object") {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      sorted[key] = canonicalizeJson((value as Record<string, unknown>)[key]);
    }
    return sorted;
  }
  return value;
}

export function computeApprovalActionId(
  tool: string,
  summary: string,
  args: JsonObject,
): string {
  const payload = JSON.stringify({ tool, summary, arguments: canonicalizeJson(args) });
  return `act_${createHash("sha256").update(payload).digest("hex").slice(0, 12)}`;
}

/**
 * Ask the user to approve a tool call. The question is written to `ApprovalsDoc`
 * and the run parks on a durable signal, so a restart does not lose it.
 *
 * `scope` is memoized per tool call, so the same command is not asked twice.
 */
export async function approvalGate(
  api: ToolExecutionApi,
  context: Context,
  options: {
    tool: string;
    summary: string;
    arguments: JsonObject;
    scope?: string;
  },
): Promise<ApprovalGate> {
  const scope = options.scope ?? options.tool;
  const approvalId = await api.memo<string>(`approval.id.${scope}`, randomUUID(), context);
  const until = await api.memo<number>(
    `approval.until.${scope}`,
    api.now() + 24 * 60 * 60 * 1_000,
    context,
  );
  const state = await api.readSignal(ApprovalDecision, approvalId, context);
  const mark = async (status: "allowed" | "denied" | "expired") => {
    await api.commit(async (tx) => {
      const doc = await tx.doc(ApprovalsDoc);
      const item = doc.items.find((candidate) => candidate.id === approvalId);
      if (item && item.status === "pending") {
        item.status = status;
        item.decidedAt = api.now();
      }
    }, context);
  };
  if (state?.kind === "value") {
    if (state.value.allow) {
      await mark("allowed");
      return { kind: "allowed" };
    }
    await mark("denied");
    return { kind: "denied", message: "The user denied this action." };
  }
  if (state?.kind === "expired") {
    await mark("expired");
    return { kind: "expired", message: "The approval request expired." };
  }
  await api.commit(async (tx) => {
    const doc = await tx.doc(ApprovalsDoc);
    if (!doc.items.some((candidate) => candidate.id === approvalId)) {
      doc.items.push({
        id: approvalId,
        actionId: computeApprovalActionId(options.tool, options.summary, options.arguments),
        taskId: String(api.taskId),
        conversationId: String(api.conversationId),
        tool: options.tool,
        summary: options.summary,
        arguments: options.arguments,
        status: "pending",
        createdAt: api.now(),
        expiresAt: until,
      });
      if (doc.items.length > 50) doc.items.splice(0, doc.items.length - 50);
    }
  }, context);
  return {
    kind: "park",
    park: {
      kind: "sleep",
      signals: [ApprovalDecision.key(approvalId)],
      until,
      checkpoint: { approvalId },
    },
  };
}
