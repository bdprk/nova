import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DISPLAY_NAME_MAX } from "../auth/policy.ts";
import { HttpError } from "../http.ts";

/**
 * The per-account assistant profile.
 *
 * It lives in the shard (`persona.json`), not in the instance config: two
 * accounts on the same server must be able to call their agent different
 * names and give it different standing instructions. The instance config
 * stays as the fallback for an account that has never set one.
 */

export const INSTRUCTIONS_MAX = 4_000;

export type PersonaProfile = {
  displayName?: string;
  instructions?: string;
  updatedAt: number;
};

/** What the running host reads on every run, so a save applies immediately. */
export type PersonaRef = {
  displayName: string;
  instructions?: string;
};

export function personaPath(dataDir: string): string {
  return join(dataDir, "persona.json");
}

function clean(value: unknown, name: string, max: number): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new HttpError(400, `${name} must be a string`);
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  if (trimmed.length > max) throw new HttpError(400, `${name} must be at most ${max} characters`);
  return trimmed;
}

export async function loadPersona(dataDir: string): Promise<PersonaProfile | undefined> {
  try {
    const raw = JSON.parse(await readFile(personaPath(dataDir), "utf8")) as Record<string, unknown>;
    return {
      displayName: typeof raw.displayName === "string" ? raw.displayName : undefined,
      instructions: typeof raw.instructions === "string" ? raw.instructions : undefined,
      updatedAt: typeof raw.updatedAt === "number" ? raw.updatedAt : 0,
    };
  } catch {
    // Missing or unreadable means "never configured"; the instance config wins.
    return undefined;
  }
}

export async function savePersona(dataDir: string, body: Record<string, unknown>): Promise<PersonaProfile> {
  const displayName = clean(body.displayName, "displayName", DISPLAY_NAME_MAX);
  const instructions = clean(body.instructions, "instructions", INSTRUCTIONS_MAX);
  const profile: PersonaProfile = { displayName, instructions, updatedAt: Date.now() };
  const path = personaPath(dataDir);
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(profile, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  await rename(temporary, path);
  return profile;
}

/** Folds a saved profile over the instance defaults. */
export function resolvePersona(config: { displayName: string; persona?: string }, profile?: PersonaProfile): PersonaRef {
  return {
    displayName: profile?.displayName ?? config.displayName,
    instructions: profile?.instructions ?? config.persona,
  };
}
