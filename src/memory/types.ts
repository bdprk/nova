export type MemoryKind = "fact" | "preference" | "person" | "project" | "decision" | "procedure" | "event";

export type MemoryScope = "global" | "conversation";

export type MemorySource = "user" | "agent" | "import";

export type MemoryItem = {
  id: string;
  text: string;
  kind: MemoryKind;
  scope: MemoryScope;
  tags: string[];
  source: MemorySource;
  confidence: number;
  createdAt: number;
  updatedAt: number;
  lastUsedAt?: number;
  useCount: number;
  revision: number;
  validUntil?: number;
  supersedes?: string;
  conversationId?: string;
};

export type MemoryQuery = {
  query?: string;
  kind?: MemoryKind;
  scope?: MemoryScope;
  limit?: number;
  includeExpired?: boolean;
  conversationId?: string;
};

export const MEMORY_KINDS: readonly MemoryKind[] = [
  "fact",
  "preference",
  "person",
  "project",
  "decision",
  "procedure",
  "event",
];

export const MEMORY_SCOPES: readonly MemoryScope[] = ["global", "conversation"];
