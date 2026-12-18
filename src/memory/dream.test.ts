import test from "node:test";
import assert from "node:assert/strict";
import { applyDreamProposal, extractDreamProposals } from "./dream.ts";
import type { MemoryItem } from "./types.ts";

test("extractDreamProposals captures user preferences with evidence and ignores assistant/duplicates", () => {
  const existing: MemoryItem[] = [
    {
      id: "m1",
      text: "以后默认用 pnpm 而不是 npm",
      kind: "preference",
      scope: "account",
      tags: [],
      source: "user",
      confidence: 1,
      createdAt: 1000,
      updatedAt: 1000,
      useCount: 0,
      revision: 1,
    },
  ];
  const entries = [
    { id: "e1", role: "assistant" as const, text: "以后默认用 yarn 吧", createdAt: 2000 },
    { id: "e2", role: "user" as const, text: "以后默认用 pnpm 而不是 npm", createdAt: 2100 },
    { id: "e3", role: "user" as const, text: "请记住，所有数据库迁移脚本都要保留回滚 SQL", createdAt: 2200 },
    { id: "e4", role: "user" as const, text: "以后回复尽量简洁，不要输出长表格", createdAt: 2300 },
  ];

  const proposals = extractDreamProposals("conv-42", entries, existing, { now: 3000 });
  assert.equal(proposals.length, 2);
  assert.equal(proposals[0]?.kind, "fact");
  assert.equal(proposals[0]?.evidenceRef.conversationId, "conv-42");
  assert.equal(proposals[0]?.evidenceRef.entryId, "e3");
  assert.equal(proposals[1]?.kind, "preference");
});

test("applyDreamProposal lands pending in inbox and rejects stale revision conflicts", () => {
  const items: MemoryItem[] = [
    {
      id: "old-1",
      text: "默认端口 3000",
      kind: "fact",
      scope: "account",
      tags: [],
      source: "user",
      confidence: 1,
      createdAt: 1000,
      updatedAt: 1000,
      useCount: 0,
      revision: 3,
    },
  ];

  const stale = applyDreamProposal(items, {
    text: "默认端口改为 4317",
    kind: "decision",
    scope: "account",
    tags: ["autodream"],
    confidence: 0.8,
    supersedes: "old-1",
    expectedRevision: 2,
    evidenceRef: { conversationId: "c1", capturedAt: 2000 },
  });
  assert.deepEqual(stale, { ok: false, reason: "revision_conflict" });

  const fresh = applyDreamProposal(items, {
    text: "默认端口改为 4317",
    kind: "decision",
    scope: "account",
    tags: ["autodream"],
    confidence: 0.8,
    supersedes: "old-1",
    expectedRevision: 3,
    evidenceRef: { conversationId: "c1", entryId: "e9", capturedAt: 2000 },
  });
  assert.equal(fresh.ok, true);
  if (fresh.ok) {
    assert.equal(fresh.item.pending, true);
    assert.equal(fresh.item.evidenceRef?.entryId, "e9");
  }
});
