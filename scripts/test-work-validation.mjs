/**
 * Reminder and routine validation must answer 400, not 500.
 *
 * The host used to throw plain Errors for business-rule violations (past due
 * time, bad daily time, out-of-range interval). Those fell through to the
 * server's 500 catch, turning a user mistake into a server fault.
 */
import { createNovaHarness } from "./lib/nova-harness.mjs";

const h = await createNovaHarness({
  prefix: "nova-work-validation",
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
  const conv = await alice.call("/api/conversations", { method: "POST", csrf, body: JSON.stringify({ title: "validation" }) });
  const id = conv.body?.conversation?.id;

  const past = await alice.call("/api/reminders", {
    method: "POST", csrf,
    body: JSON.stringify({ conversationId: id, text: "past", dueAt: 1_000_000_000_000 }),
  });
  check("a past reminder is a 400", past.status, 400);
  check("past reminder has a clear error", /future/.test(String(past.body?.error)), true);

  const badTime = await alice.call("/api/routines", {
    method: "POST", csrf,
    body: JSON.stringify({ conversationId: id, title: "t", prompt: "p", schedule: { kind: "daily", time: "99:99" } }),
  });
  check("a bad daily time is a 400", badTime.status, 400);

  const badInterval = await alice.call("/api/routines", {
    method: "POST", csrf,
    body: JSON.stringify({ conversationId: id, title: "t", prompt: "p", schedule: { kind: "interval", minutes: -5 } }),
  });
  check("an out-of-range interval is a 400", badInterval.status, 400);

  const good = await alice.call("/api/routines", {
    method: "POST", csrf,
    body: JSON.stringify({ conversationId: id, title: "t", prompt: "p", schedule: { kind: "daily", time: "08:00" } }),
  });
  check("a valid routine still works", good.status, 201);

  const goal = await alice.call("/api/goals", {
    method: "POST", csrf,
    body: JSON.stringify({ title: "t", objective: "o", conversationId: id }),
  });
  const gid = goal.body?.goal?.id;
  const badStatus = await alice.call(`/api/goals/${gid}/status`, {
    method: "POST", csrf,
    body: JSON.stringify({ status: "bogus" }),
  });
  check("an unknown goal status is a 400", badStatus.status, 400);

  const blankMemory = await alice.call("/api/memory", {
    method: "POST", csrf,
    body: JSON.stringify({ text: "   ", kind: "fact" }),
  });
  check("blank memory text is a 400", blankMemory.status, 400);

  const badModel = await alice.call("/api/bots", {
    method: "POST", csrf,
    body: JSON.stringify({ name: "b", provider: "openai", modelId: "gpt-typo" }),
  });
  check("an unknown model is a 400", badModel.status, 400);

  const badSkillId = await alice.call("/api/skills", {
    method: "POST", csrf,
    body: JSON.stringify({ id: "../evil", name: "x", description: "d", instructions: "i" }),
  });
  check("an invalid skill id is a 400", badSkillId.status, 400);

  const stillHealthy = await alice.call("/api/bots");
  check("session survives validation errors", stillHealthy.status, 200);
} finally {
  await h.stop();
}
