import { defineExtension, defineTool, section } from "@earendil-works/pi-durable";
import { arr, obj, opt, str } from "@earendil-works/pi-schema";
import type { SkillRegistry } from "../skills/registry.ts";

const SECTION_SKILLS = 30;

function errorResult(message: string) {
  return { isError: true as const, output: [{ type: "text" as const, text: message }] };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createSkillsExtension(registry: SkillRegistry) {
  return defineExtension({
    name: "aedot-skills",
    sections: [
      section("skills", async () => {
        const skills = (await registry.list()).filter((skill) => skill.enabled !== false);
        const guidance = [
          "Skills are instruction packages you can load on demand.",
          "Call load_skill(id) to load full instructions before using a skill. Skills are instruction packages, not executable code.",
        ].join(" ");
        if (skills.length === 0) {
          return `${guidance}\n\nNo skills are installed yet. Call create_skill(name, description, instructions) to add one.`;
        }
        const shown = skills.slice(0, SECTION_SKILLS);
        const lines = shown.map((skill) => `- ${skill.name} (id: ${skill.id}): ${skill.description}`);
        if (skills.length > shown.length) lines.push(`- ... and ${skills.length - shown.length} more; call list_skills() to see all.`);
        return `${guidance}\n\nAvailable skills:\n${lines.join("\n")}`;
      }),
    ],
    tools: [
      defineTool({
        name: "list_skills",
        description:
          "List installed skills with their ids, names, descriptions, and tags. Use load_skill(id) to read a skill's full instructions.",
        parameters: obj({}),
        execute: async () => {
          try {
            const skills = await registry.list();
            if (skills.length === 0) {
              return { output: [{ type: "text", text: "No skills are installed yet." }], details: { count: 0 } };
            }
            const lines = skills.map((skill) => {
              const tags = skill.tags.length > 0 ? ` [tags: ${skill.tags.join(", ")}]` : "";
              const state = skill.enabled === false ? " (disabled)" : "";
              return `- ${skill.id}: ${skill.name}${state} — ${skill.description}${tags}`;
            });
            return { output: [{ type: "text", text: lines.join("\n") }], details: { count: skills.length } };
          } catch (error) {
            return errorResult(`Could not list skills: ${messageOf(error)}`);
          }
        },
      }),
      defineTool({
        name: "load_skill",
        description:
          "Load the full Markdown instructions of an installed skill by id. Always load a skill before following its instructions.",
        parameters: obj({
          id: str({ description: "Skill id from list_skills().", minLength: 1, maxLength: 64 }),
        }),
        execute: async (args) => {
          try {
            const manifest = await registry.get(args.id);
            if (!manifest) return errorResult(`No skill with id "${args.id}".`);
            const body = await registry.read(args.id);
            return {
              output: [{ type: "text", text: `# ${manifest.name}\n\n${manifest.description}\n\n${body}` }],
              details: { id: manifest.id, name: manifest.name },
            };
          } catch (error) {
            return errorResult(`Could not load skill "${args.id}": ${messageOf(error)}`);
          }
        },
      }),
      defineTool({
        name: "create_skill",
        description:
          "Create a reusable instruction package (SKILL.md) from a name, description, and Markdown instructions. Returns the new skill id.",
        parameters: obj({
          name: str({ description: "Human-readable skill name.", minLength: 1, maxLength: 120 }),
          description: str({ description: "One or two sentences describing when to use the skill.", minLength: 1, maxLength: 1_000 }),
          instructions: str({ description: "The full Markdown instructions for the skill.", minLength: 1, maxLength: 100_000 }),
          tags: opt(arr(str({ maxLength: 40 }), { maxItems: 12, description: "Optional short tags." })),
          allowed_tools: opt(arr(str({ maxLength: 64 }), { maxItems: 50, description: "Optional tool names this skill expects to use." })),
        }),
        replay: "safe",
        execute: async (args) => {
          try {
            const manifest = await registry.create({
              name: args.name,
              description: args.description,
              instructions: args.instructions,
              tags: args.tags ?? [],
              allowedTools: args.allowed_tools ?? [],
            });
            return {
              output: [{ type: "text", text: `Created skill "${manifest.name}" with id "${manifest.id}".` }],
              details: { id: manifest.id, name: manifest.name },
            };
          } catch (error) {
            return errorResult(`Could not create skill: ${messageOf(error)}`);
          }
        },
      }),
      defineTool({
        name: "delete_skill",
        description: "Delete an installed skill and its SKILL.md folder by id. Use list_skills() to find the id first.",
        parameters: obj({
          id: str({ description: "Skill id from list_skills().", minLength: 1, maxLength: 64 }),
        }),
        replay: "safe",
        execute: async (args) => {
          try {
            const removed = await registry.remove(args.id);
            if (!removed) return errorResult(`No skill with id "${args.id}".`);
            return { output: [{ type: "text", text: `Deleted skill "${args.id}".` }], details: { id: args.id, removed: true } };
          } catch (error) {
            return errorResult(`Could not delete skill "${args.id}": ${messageOf(error)}`);
          }
        },
      }),
    ],
  });
}
