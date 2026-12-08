import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SkillRegistry } from "./registry.ts";

async function withRegistry(run: (registry: SkillRegistry, root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "nova-skills-"));
  try {
    await run(new SkillRegistry(root), root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function writeSkill(root: string, id: string, frontmatter: string, body = "Do the thing.\n"): Promise<void> {
  const dir = join(root, id);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "SKILL.md"), `---\n${frontmatter}\n---\n\n${body}`, "utf8");
}

test("a well-formed skill loads with its metadata", async () => {
  await withRegistry(async (registry, root) => {
    await writeSkill(
      root,
      "weekly-review",
      'name: "Weekly Review"\ndescription: "Summarize the week"\ntags: [review, planning]\nallowedTools: ["read_file"]\nversion: "1.2"',
    );
    const skill = await registry.get("weekly-review");
    assert.equal(skill?.name, "Weekly Review");
    assert.deepEqual(skill?.tags, ["review", "planning"]);
    assert.deepEqual(skill?.allowedTools, ["read_file"]);
    assert.equal(skill?.version, "1.2");
    assert.equal(skill?.enabled, true);
  });
});

test("a wrong field type is an error, not a silently dropped field", async () => {
  await withRegistry(async (registry, root) => {
    await writeSkill(root, "bad-tags", 'name: "Bad"\ndescription: "x"\ntags:\n  nested: value');
    await assert.rejects(() => registry.get("bad-tags"), /"tags" must be a list/);

    await writeSkill(root, "bad-name", "name: [one, two]\ndescription: x");
    await assert.rejects(() => registry.get("bad-name"), /"name" must be a string/);

    await writeSkill(root, "bad-enabled", 'name: "x"\ndescription: "y"\nenabled: maybe');
    await assert.rejects(() => registry.get("bad-enabled"), /"enabled" must be true or false/);
  });
});

test("string booleans are still accepted for hand-written skills", async () => {
  await withRegistry(async (registry, root) => {
    await writeSkill(root, "string-bool", 'name: "x"\ndescription: "y"\nenabled: "false"');
    assert.equal((await registry.get("string-bool"))?.enabled, false);
  });
});

test("over-long fields are rejected with the limit in the message", async () => {
  await withRegistry(async (registry, root) => {
    await writeSkill(root, "long-desc", `name: "x"\ndescription: "${"d".repeat(1_001)}"`);
    await assert.rejects(() => registry.get("long-desc"), /longer than 1000 characters/);

    const manyTags = Array.from({ length: 13 }, (_, index) => `t${index}`).join(", ");
    await writeSkill(root, "many-tags", `name: "x"\ndescription: "y"\ntags: [${manyTags}]`);
    await assert.rejects(() => registry.get("many-tags"), /more than 12 entries/);
  });
});

test("list reports broken skills as errors instead of failing the whole list", async () => {
  await withRegistry(async (registry, root) => {
    await writeSkill(root, "good", 'name: "Good"\ndescription: "fine"');
    await writeSkill(root, "broken", "name: [nope]\ndescription: x");
    const skills = await registry.list();
    assert.deepEqual(skills.map((skill) => skill.id), ["good"]);
    const errors = registry.listErrors();
    assert.equal(errors.length, 1);
    assert.match(errors[0]?.error ?? "", /"name" must be a string/);
  });
});

test("a missing frontmatter block is still a hard error", async () => {
  await withRegistry(async (registry, root) => {
    const dir = join(root, "no-frontmatter");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "SKILL.md"), "# Just a body\n", "utf8");
    await assert.rejects(() => registry.get("no-frontmatter"), /missing YAML frontmatter/);
  });
});
