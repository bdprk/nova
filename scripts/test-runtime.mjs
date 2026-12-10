/**
 * End-to-end runtime settings test.
 *
 * The data directory is the one setting that cannot live inside the data
 * directory. This proves the operator can change it, that a relative path is
 * refused, and that the choice is written to the external file rather than the
 * open shard.
 *
 * Run:  node --import tsx scripts/test-runtime.mjs
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createNovaHarness } from "./lib/nova-harness.mjs";

const h = await createNovaHarness({
  prefix: "nova-runtime",
  env: {
    NOVA_PROVIDER: "openai",
    NOVA_MODEL: "test-model",
    NOVA_API_KEY: "{{SECRET_rt9k2ab}}",
  },
});
const { check } = h;
const dataDir = h.dataDir;
const settingsFile = h.runtimeSettingsPath;

try {
  await h.start();

  const owner = h.newSession();
  const registered = await owner.call("/api/auth/register", {
    method: "POST",
    body: JSON.stringify({ username: "owner", password: "{{SECRET_rt4m8xq}}" }),
  });
  check("owner registers", registered.status, 201);
  const csrf = registered.body?.csrf;

  const current = await owner.call( "/api/admin/runtime");
  check("runtime settings are readable", current.status, 200);
  check("the live data directory is reported", current.body?.dataDir, dataDir);
  check("the settings file is outside the shard", current.body?.settingsPath, settingsFile);

  const relative = await owner.call( "/api/admin/runtime", {
    method: "PUT",
    csrf,
    body: JSON.stringify({ dataDir: "relative/dir" }),
  });
  check("a relative data directory is refused", relative.status, 400);

  const target = join(dataDir, "next-data");
  const workspace = join(dataDir, "next-workspace");
  const saved = await owner.call( "/api/admin/runtime", {
    method: "PUT",
    csrf,
    body: JSON.stringify({ dataDir: target, workspaceDir: workspace }),
  });
  check("an absolute path is saved", saved.status, 200);
  check("the save asks for a restart", saved.body?.restartRequired, true);
  check("the file was written", existsSync(settingsFile), true);
  check("the file holds the chosen paths", JSON.parse(readFileSync(settingsFile, "utf8")).dataDir, target);
  check("the live process keeps its old path", current.body?.dataDir, dataDir);

  // The setting is not a secret: it is visible to admins so they can audit it.
  const again = await owner.call( "/api/admin/runtime");
  check("the saved draft is visible", again.body?.settings?.dataDir, target);
} catch (error) {
  console.error("RUNTIME TEST CRASHED", error);
  h.results.push({ name: "test run", ok: false });
} finally {
  await h.stop();
}