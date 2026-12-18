import { randomUUID } from "node:crypto";
import { normalizeMemoryText } from "./service.ts";
import type { MemoryEvidenceRef, MemoryItem, MemoryKind, MemoryScope } from "./types.ts";

export type DreamTranscriptEntry = {
  readonly id?: string;
  readonly role: "user" | "assistant" | "system" | "tool";
  readonly text: string;
  readonly createdAt: number;
};

export type DreamProposal = {
  readonly text: string;
  readonly kind: MemoryKind;
  readonly scope: MemoryScope;
  readonly tags: string[];
  readonly confidence: number;
  readonly evidenceRef: MemoryEvidenceRef;
  readonly supersedes?: string;
  readonly expectedRevision?: number;
};

const SIGNAL_PATTERNS: ReadonlyArray<{ readonly kind: MemoryKind; readonly pattern: RegExp }> = [
  { kind: "preference", pattern: /(?:以后|今后|默认用|请始终|不要再|我偏好|我习惯|prefer\b|always use\b|never use\b)/i },
  { kind: "decision", pattern: /(?:决定采用|确定使用|最终方案|we decided\b|decision:)/i },
  { kind: "fact", pattern: /(?:记住|请记住|remember that\b|note that\b)/i },
];

const MAX_EXCERPT_CHARS = 240;

function matchSignal(text: string): MemoryKind | undefined {
  for (const rule of SIGNAL_PATTERNS) {
    if (rule.pattern.test(text)) return rule.kind;
  }
  return undefined;
}

export function extractDreamProposals(
  conversationId: string,
  entries: readonly DreamTranscriptEntry[],
  existingItems: readonly MemoryItem[],
  options: { readonly scope?: MemoryScope; readonly maxProposals?: number; readonly now?: number } = {},
): DreamProposal[] {
  const scope = options.scope ?? "account";
  const maxProposals = Math.max(1, options.maxProposals ?? 8);
  const now = options.now ?? Date.now();
  const seen = new Set(existingItems.map((item) => normalizeMemoryText(item.text)));
  const proposals: DreamProposal[] = [];

  for (const entry of entries) {
    if (proposals.length >= maxProposals) break;
    // Only user utterances qualify as primary evidence for AutoDream.
    if (entry.role !== "user") continue;
    const cleaned = entry.text.trim();
    if (cleaned.length < 8 || cleaned.length > 500) continue;
    const kind = matchSignal(cleaned);
    if (!kind) continue;
    const normalized = normalizeMemoryText(cleaned);
    if (seen.has(normalized)) continue;
    seen.add(normalized);

    proposals.push({
      text: cleaned,
      kind,
      scope,
      tags: ["autodream", kind],
      confidence: 0.75,
      evidenceRef: {
        conversationId,
        entryId: entry.id,
        excerpt: cleaned.slice(0, MAX_EXCERPT_CHARS),
        capturedAt: entry.createdAt || now,
      },
    });
  }

  return proposals;
}

export type ApplyDreamResult =
  | { readonly ok: true; readonly item: MemoryItem }
  | { readonly ok: false; readonly reason: "duplicate" | "revision_conflict" };

export function applyDreamProposal(
  items: MemoryItem[],
  proposal: DreamProposal,
  now = Date.now(),
): ApplyDreamResult {
  const normalized = normalizeMemoryText(proposal.text);
  if (items.some((item) => normalizeMemoryText(item.text) === normalized)) {
    return { ok: false, reason: "duplicate" };
  }

  if (proposal.supersedes) {
    const target = items.find((item) => item.id === proposal.supersedes);
    if (target && proposal.expectedRevision !== undefined && target.revision !== proposal.expectedRevision) {
      return { ok: false, reason: "revision_conflict" };
    }
  }

  const item: MemoryItem = {
    id: randomUUID(),
    text: proposal.text,
    kind: proposal.kind,
    scope: proposal.scope,
    tags: [...proposal.tags],
    source: "agent",
    confidence: proposal.confidence,
    createdAt: now,
    updatedAt: now,
    useCount: 0,
    revision: 1,
    pending: true,
    supersedes: proposal.supersedes,
    evidenceRef: proposal.evidenceRef,
    conversationId: proposal.scope === "conversation" ? proposal.evidenceRef.conversationId : undefined,
  };
  items.push(item);
  return { ok: true, item };
}
