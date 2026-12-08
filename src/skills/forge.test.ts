import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SkillForge, draftFromTranscript } from "./forge.ts";
import { SkillRegistry } from "./registry.ts";

type Harness = {
  base: string;
  registryRoot: string;
  draftRoot: string;
  registry: SkillRegistry;
  forge: SkillForge;
};

async function harness(): Promise<Harness> {
  const base = await mkdtemp(join(tmpdir(), "aedot-forge-"));
  const registryRoot = join(base, "skills");
  const draftRoot = join(base, "skills-drafts");
  const registry = new SkillRegistry(registryRoot);
  return { base, registryRoot, draftRoot, registry, forge: new SkillForge(draftRoot, registry) };
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

const baseDraft = {
  name: "Weekly Review",
  description: "Summarize the week and plan the next one.",
  instructions: "# Weekly Review\n\n1. Collect notes.\n2. Summarize.",
};

test("create stores a pending draft that list and get round-trip", async () => {
  const h = await harness();
  try {
    const created = await h.forge.create(baseDraft, 1_000);
    assert.equal(created.id, "weekly-review");
    assert.equal(created.status, "pending");
    assert.equal(created.createdAt, 1_000);
    assert.equal(created.updatedAt, 1_000);
    assert.deepEqual(created.source, { kind: "manual" });

    const listed = await h.forge.list();
    assert.equal(listed.length, 1);
    assert.equal(listed[0]?.id, created.id);
    assert.equal(listed[0]?.status, "pending");

    const fetched = await h.forge.get(created.id);
    assert.deepEqual(fetched, created);
    assert.ok(await exists(join(h.draftRoot, created.id, "SKILL.md")));
    assert.ok(await exists(join(h.draftRoot, created.id, "draft.json")));
    assert.equal(await exists(join(h.registryRoot, created.id)), false);
  } finally {
    await rm(h.base, { recursive: true, force: true });
  }
});

test("create validates required fields", async () => {
  const h = await harness();
  try {
    await assert.rejects(() => h.forge.create({ ...baseDraft, name: "  " }), /name is empty/);
    await assert.rejects(() => h.forge.create({ ...baseDraft, description: "" }), /description is empty/);
    await assert.rejects(() => h.forge.create({ ...baseDraft, instructions: " " }), /instructions are empty/);
    await assert.rejects(() => h.forge.create({ ...baseDraft, id: "../escape" }), /Invalid draft id/);
    await assert.rejects(() => h.forge.create({ ...baseDraft, name: "x".repeat(121) }), /too long/);
  } finally {
    await rm(h.base, { recursive: true, force: true });
  }
});

test("creating twice with the same name yields distinct ids", async () => {
  const h = await harness();
  try {
    const first = await h.forge.create(baseDraft);
    const second = await h.forge.create(baseDraft);
    const third = await h.forge.create(baseDraft);
    assert.equal(first.id, "weekly-review");
    assert.equal(second.id, "weekly-review-2");
    assert.equal(third.id, "weekly-review-3");
    assert.equal((await h.forge.list()).length, 3);
  } finally {
    await rm(h.base, { recursive: true, force: true });
  }
});

test("approve writes a real skill into the registry", async () => {
  const h = await harness();
  try {
    const draft = await h.forge.create(baseDraft, 2_000);
    const approved = await h.forge.approve(draft.id, 3_000);
    assert.equal(approved.status, "approved");
    assert.equal(approved.approvedSkillId, draft.id);
    assert.equal(approved.updatedAt, 3_000);

    const skill = await h.registry.get(approved.approvedSkillId ?? "");
    assert.ok(skill);
    assert.equal(skill.name, baseDraft.name);
    assert.equal(skill.description, baseDraft.description);
    assert.equal(await h.registry.read(draft.id), `${baseDraft.instructions}\n`);

    const stored = await h.forge.get(draft.id);
    assert.equal(stored?.status, "approved");
    assert.equal(stored?.approvedSkillId, draft.id);
  } finally {
    await rm(h.base, { recursive: true, force: true });
  }
});

test("approving twice throws", async () => {
  const h = await harness();
  try {
    const draft = await h.forge.create(baseDraft);
    await h.forge.approve(draft.id);
    await assert.rejects(() => h.forge.approve(draft.id), /already approved/);
  } finally {
    await rm(h.base, { recursive: true, force: true });
  }
});

test("approve picks a suffixed id when the registry id is taken", async () => {
  const h = await harness();
  try {
    await h.registry.create({
      id: "weekly-review",
      name: "Existing",
      description: "Already in the registry.",
      instructions: "Do something else.",
    });
    const draft = await h.forge.create(baseDraft);
    const approved = await h.forge.approve(draft.id);
    assert.equal(approved.approvedSkillId, "weekly-review-2");
    const skill = await h.registry.get("weekly-review-2");
    assert.equal(skill?.name, baseDraft.name);
    const original = await h.registry.get("weekly-review");
    assert.equal(original?.name, "Existing");
  } finally {
    await rm(h.base, { recursive: true, force: true });
  }
});

test("discard keeps the draft on disk and leaves the registry alone", async () => {
  const h = await harness();
  try {
    const draft = await h.forge.create(baseDraft, 4_000);
    const discarded = await h.forge.discard(draft.id, 5_000);
    assert.equal(discarded.status, "discarded");
    assert.equal(discarded.updatedAt, 5_000);
    assert.ok(await exists(join(h.draftRoot, draft.id, "SKILL.md")));
    assert.equal(await exists(join(h.registryRoot, draft.id)), false);
    await assert.rejects(() => h.forge.discard(draft.id), /already discarded/);
    await assert.rejects(() => h.forge.approve(draft.id), /already discarded/);
  } finally {
    await rm(h.base, { recursive: true, force: true });
  }
});

test("remove hard-deletes a draft directory", async () => {
  const h = await harness();
  try {
    const draft = await h.forge.create(baseDraft);
    assert.equal(await h.forge.remove(draft.id), true);
    assert.equal(await h.forge.get(draft.id), undefined);
    assert.equal(await h.forge.remove(draft.id), false);
  } finally {
    await rm(h.base, { recursive: true, force: true });
  }
});

test("list skips malformed directories instead of throwing", async () => {
  const h = await harness();
  try {
    const good = await h.forge.create(baseDraft);
    await h.forge.ensureRoot();
    const { mkdir, writeFile } = await import("node:fs/promises");
    await mkdir(join(h.draftRoot, "broken"), { recursive: true });
    await writeFile(join(h.draftRoot, "broken", "draft.json"), "{not json", "utf8");
    await mkdir(join(h.draftRoot, "skill-only"), { recursive: true });
    await writeFile(join(h.draftRoot, "skill-only", "SKILL.md"), "---\nname: x\ndescription: y\n---\n", "utf8");
    await writeFile(join(h.draftRoot, "loose-file"), "ignored", "utf8");

    const listed = await h.forge.list();
    assert.deepEqual(listed.map((draft) => draft.id), [good.id]);
  } finally {
    await rm(h.base, { recursive: true, force: true });
  }
});

test("list sorts pending first then newest first", async () => {
  const h = await harness();
  try {
    const old = await h.forge.create({ ...baseDraft, name: "Old pending" }, 1_000);
    const fresh = await h.forge.create({ ...baseDraft, name: "Fresh pending" }, 3_000);
    const approvedDraft = await h.forge.create({ ...baseDraft, name: "Approved" }, 2_000);
    await h.forge.approve(approvedDraft.id, 4_000);

    const listed = await h.forge.list();
    assert.deepEqual(
      listed.map((draft) => draft.id),
      [fresh.id, old.id, approvedDraft.id],
    );
  } finally {
    await rm(h.base, { recursive: true, force: true });
  }
});

test("draftFromTranscript builds deterministic Markdown", () => {
  const input = {
    title: "Deploy the docs site",
    userMessages: ["Deploy the docs site", "Deploy the docs site", "Check the build", "Deploy the docs site"],
    assistantMessages: ["Done."],
    toolNames: ["shell", "read_file", "shell", "write_file"],
    conversationId: "conv-1",
    entryIds: [1, 2, 3],
    rationale: "Repeated procedure.",
  };
  const first = draftFromTranscript(input, { id: "deploy-the-docs-site", now: 9_000 });
  const second = draftFromTranscript(input, { id: "deploy-the-docs-site", now: 9_000 });
  assert.deepEqual(first, second);

  assert.equal(first.id, "deploy-the-docs-site");
  assert.equal(first.name, "Deploy the docs site");
  assert.match(first.description, /Procedure distilled from a completed conversation: Deploy the docs site\./);
  assert.ok((first.description ?? "").length <= 1_000);
  assert.match(first.instructions, /^# Deploy the docs site/);
  assert.match(first.instructions, /## When to use/);
  assert.match(first.instructions, /"Deploy the docs site"/);
  assert.match(first.instructions, /## Steps/);
  assert.equal(first.instructions.match(/Deploy the docs site/g)?.length, 3);
  assert.match(first.instructions, /1\. Deploy the docs site/);
  assert.match(first.instructions, /2\. Check the build/);
  assert.match(first.instructions, /3\. Use the tools: shell, read_file, write_file\./);
  assert.match(first.instructions, /## Verify\n\nConfirm the result matches the original request before reporting back\./);
  assert.match(
    first.instructions,
    /## Source\n\nDerived from 4 user message\(s\) and 4 tool call\(s\) in a completed conversation\./,
  );
  assert.deepEqual(first.tags, ["forged", "deploy", "the", "docs"]);
  assert.deepEqual(first.allowedTools, ["shell", "read_file", "write_file"]);
  assert.deepEqual(first.source, { kind: "conversation", conversationId: "conv-1", entryIds: [1, 2, 3] });
});

test("draftFromTranscript omits empty sections and caps lists", () => {
  const empty = draftFromTranscript(
    { title: "   ", userMessages: [], toolNames: [] },
    { id: "untitled-procedure", now: 0 },
  );
  assert.equal(empty.name, "untitled-procedure");
  assert.equal(empty.instructions, "# untitled-procedure\n\n## Verify\n\nConfirm the result matches the original request before reporting back.\n");
  assert.deepEqual(empty.tags, ["forged"]);
  assert.deepEqual(empty.allowedTools, []);
  assert.deepEqual(empty.source, { kind: "conversation" });

  const many = draftFromTranscript(
    {
      title: "t",
      userMessages: Array.from({ length: 12 }, (_value, index) => `request ${index}`),
      toolNames: Array.from({ length: 25 }, (_value, index) => `tool_${index}`),
    },
    { id: "t", now: 0 },
  );
  assert.equal(many.allowedTools?.length, 20);
  assert.equal(many.instructions.match(/^(\d+)\. /gm)?.length, 9);
});

test("list on a missing root returns an empty array", async () => {
  const base = await mkdtemp(join(tmpdir(), "aedot-forge-"));
  try {
    const forge = new SkillForge(join(base, "does-not-exist"), new SkillRegistry(join(base, "skills")));
    assert.deepEqual(await forge.list(), []);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("draft.json records source, rationale and history", async () => {
  const h = await harness();
  try {
    const draft = await h.forge.create(
      {
        ...baseDraft,
        source: { kind: "conversation", conversationId: "conv-9", entryIds: [4, 5] },
        rationale: "Worth keeping.",
      },
      6_000,
    );
    const text = await readFile(join(h.draftRoot, draft.id, "draft.json"), "utf8");
    const parsed = JSON.parse(text) as Record<string, unknown>;
    assert.equal(parsed.status, "pending");
    assert.deepEqual(parsed.source, { kind: "conversation", conversationId: "conv-9", entryIds: [4, 5] });
    assert.equal(parsed.rationale, "Worth keeping.");
    assert.equal(parsed.createdAt, 6_000);
  } finally {
    await rm(h.base, { recursive: true, force: true });
  }
});
