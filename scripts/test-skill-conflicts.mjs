/**
 * Skills API conflict test.
 *
 * Creating a duplicate skill and acting on an already-processed draft are
 * state conflicts. They must answer 409, not 500 with a server-side stack trace.
 */
import { createNovaHarness } from "./lib/nova-harness.mjs";

const h = await createNovaHarness({
  prefix: "nova-skills-http",
  env: {
    NOVA_PROVIDER: "openai",
    NOVA_MODEL: "test-model",
    NOVA_API_KEY: "test-key",
  },
});
const { check } = h;

try {
  await h.start();

  const alice = h.newSession();
  const reg = await alice.call("/api/auth/register", {
    method: "POST",
    body: JSON.stringify({ username: "alice", password: "{{SECRET_5mxkbe7w}}" }),
  });
  check("alice registers", reg.status, 201);
  const csrf = reg.body?.csrf;
  const skill = { name: "smoke", description: "test", instructions: "do test" };

  const created = await alice.call("/api/skills", { method: "POST", csrf, body: JSON.stringify(skill) });
  check("a skill is created", created.status, 201);

  const duplicate = await alice.call("/api/skills", { method: "POST", csrf, body: JSON.stringify(skill) });
  check("a duplicate skill is a 409", duplicate.status, 409);
  check("the conflict has a clear error", String(duplicate.body?.error).includes("already exists"), true);
} finally {
  await h.stop();
}
