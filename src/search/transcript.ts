import type { EntryRecord } from "@earendil-works/pi-durable";

export type TranscriptHit = {
  conversationId: string;
  entryId: number;
  kind: "user" | "assistant";
  text: string;
  excerpt: string;
  createdAt?: number;
};

function messageText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value
      .map((part) => {
        if (typeof part === "string") return part;
        if (typeof part === "object" && part !== null && "text" in part && typeof part.text === "string") {
          return part.text;
        }
        return "";
      })
      .join(" ");
  }
  return "";
}

export function entryText(entry: EntryRecord): { kind: "user" | "assistant"; text: string } | undefined {
  if (entry.kind !== "pi.user" && entry.kind !== "pi.assistant") return undefined;
  const message = entry.model?.[0];
  if (!message) return undefined;
  const text = messageText((message as { content?: unknown }).content).trim();
  if (text.length === 0) return undefined;
  return { kind: entry.kind === "pi.user" ? "user" : "assistant", text };
}

export function makeExcerpt(text: string, query: string, radius = 70): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const haystack = flat.toLowerCase();
  const positions = queryTerms(query)
    .map((term) => haystack.indexOf(term))
    .filter((index) => index >= 0);
  const at = positions.length > 0 ? Math.min(...positions) : -1;
  if (at < 0) return flat.slice(0, radius * 2);
  const matchLength = queryTerms(query).find((term) => haystack.startsWith(term, at))?.length ?? query.trim().length;
  const start = Math.max(0, at - radius);
  const end = Math.min(flat.length, at + matchLength + radius);
  return `${start > 0 ? "…" : ""}${flat.slice(start, end)}${end < flat.length ? "…" : ""}`;
}

/** Split a query into lowercase terms. Quoted phrases stay whole. */
export function queryTerms(query: string): string[] {
  const terms: string[] = [];
  for (const raw of query.toLowerCase().match(/"[^"]+"|\S+/g) ?? []) {
    const term = raw.replace(/^"|"$/g, "").trim();
    if (term.length > 0 && !terms.includes(term)) terms.push(term);
  }
  return terms;
}

export function rankTranscriptHits(
  entries: readonly EntryRecord[],
  conversationId: string,
  query: string,
  limit: number,
): TranscriptHit[] {
  const terms = queryTerms(query);
  if (terms.length === 0) return [];
  const hits: TranscriptHit[] = [];
  for (const entry of entries) {
    const content = entryText(entry);
    if (!content) continue;
    const haystack = content.text.toLowerCase();
    if (!terms.every((term) => haystack.includes(term))) continue;
    hits.push({
      conversationId,
      entryId: entry.id,
      kind: content.kind,
      text: content.text,
      excerpt: makeExcerpt(content.text, query),
    });
  }
  return hits.slice(0, limit);
}
