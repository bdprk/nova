/**
 * Admin memory-mode settings and the shard reload path.
 *
 * The memory drawer has a status label, but without this endpoint an operator
 * could only change modes through an environment variable and a restart.
 */
import { createNovaHarness } from "./lib/nova-harness.mjs";

const password = "{{SECRET_memorymode4x9}}";
const h = await createNovaHarness({ prefix: "nova-memory-mode" });
const { check, call } = h;

try {
  await h.start();
  const reg = await call("/api/auth/register", {
    method: "POST",
    body: JSON.stringify({ username: "admin", password }),
  });
  check("the first account registers as admin", reg.body?.user?.role, "admin");
  const csrf = reg.body?.csrf;

  const model = await call(
    "/api/admin/model",
    {
      method: "PUT",
      body: JSON.stringify({
        provider: "openai",
        model: "stub-model",
        baseUrl: "http://127.0.0.1:1/v1",
        apiKey: "stub",
      }),
    },
    csrf,
  );
  check("a model is configured for the shard", model.body?.ready, true);

  const initial = await call("/api/admin/memory", {}, csrf);
  check("the initial mode is the configured off mode", initial.body?.memory?.vectors, "off");

  const saved = await call("/api/admin/memory", {
    method: "PUT",
    body: JSON.stringify({ vectors: "lexical", ranking: "rrf", rerank: "off" }),
  }, csrf);
  check("the saved mode is lexical", saved.body?.memory?.vectors, "lexical");
  check("the saved ranking is rrf", saved.body?.memory?.ranking, "rrf");

  const boot = await call("/api/bootstrap", {}, csrf);
  check("the reopened shard enables the vector index", boot.body?.memoryVectors?.enabled, true);
  check("the reopened shard reports rrf", boot.body?.memoryVectors?.ranking, "rrf");

  const off = await call("/api/admin/memory", {
    method: "PUT",
    body: JSON.stringify({ vectors: "off", ranking: "tiered", rerank: "off" }),
  }, csrf);
  check("the mode can be switched back to off", off.body?.memory?.vectors, "off");
  const afterOff = await call("/api/bootstrap", {}, csrf);
  check("the reopened shard disables the vector index", afterOff.body?.memoryVectors?.enabled, false);

  const audit = await call("/api/admin/audit?limit=20", {}, csrf);
  check("memory settings are audited", (audit.body?.entries ?? []).some((entry) => entry.action === "memory_config"), true);
} catch (error) {
  console.error(error instanceof Error ? error.stack : error);
  console.error(h.log.text.slice(-4_000));
  process.exitCode = 1;
} finally {
  await h.stop();
}
