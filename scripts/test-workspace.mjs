/**
 * Workspace API test.
 *
 * Boots a real server, creates two accounts, drops a file into each account's
 * own workspace directory, and checks that the browser API lists and reads only
 * that account's files, rejects traversal, and never sees the other account.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";

const root = process.cwd();
const dataDir = mkdtempSync(join(tmpdir(), "nova-ws-http-"));
const piDir = mkdtempSync(join(tmpdir(), "nova-ws-http-pi-"));
const port = 4600 + Math.floor(Math.random() * 90);
const base = `http://127.0.0.1:${port}`;

const child = spawn(process.execPath, ["--import", "tsx", join(root, "src/server.ts")], {
  cwd: root,
  env: {
    ...process.env,
    NOVA_PORT: String(port),
    NOVA_DATA_DIR: dataDir,
    // Tests must not read the operator runtime file; its paths would win over
    // the throwaway directory this script chose.
    NOVA_RUNTIME_SETTINGS_PATH: `${dataDir}/runtime.json`,
    NOVA_CHANNELS_AUTOSTART: "false",
    NOVA_SANDBOX: "none",
    NOVA_MEMORY_VECTORS: "off",
    NOVA_PROVIDER: "openai",
    NOVA_MODEL: "test-model",
    NOVA_API_KEY: "test-key",
    PI_AGENT_DIR: piDir,
  },
  stdio: ["ignore", "pipe", "pipe"],
});
let log = "";
child.stdout.on("data", (chunk) => (log += chunk));
child.stderr.on("data", (chunk) => (log += chunk));

const results = [];
function check(name, actual, expected) {
  const ok = actual === expected;
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}  (${actual} vs ${expected})`);
}

function jar() {
  const cookies = new Map();
  return {
    header: () => [...cookies].map(([key, value]) => `${key}=${value}`).join("; "),
    absorb(response) {
      for (const line of response.headers.getSetCookie?.() ?? []) {
        const [pair] = line.split(";");
        const eq = pair.indexOf("=");
        if (eq > 0) cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
      }
    },
  };
}

async function call(session, path, init = {}) {
  const headers = { ...(init.headers ?? {}) };
  if (init.body !== undefined) headers["content-type"] = "application/json";
  const cookie = session.header();
  if (cookie) headers.cookie = cookie;
  if (init.csrf) headers["x-nova-csrf"] = init.csrf;
  const response = await fetch(`${base}${path}`, { ...init, headers });
  session.absorb(response);
  const text = await response.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = { raw: text };
  }
  return { status: response.status, body };
}

try {
  let ready = false;
  for (let attempt = 0; attempt < 240; attempt += 1) {
    try {
      const probe = await fetch(`${base}/api/health`);
      if (probe.ok) {
        ready = true;
        break;
      }
    } catch {
      // still booting
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  if (!ready) throw new Error(`server never became ready\n${log}`);

  const alice = jar();
  const bob = jar();
  const aliceReg = await call(alice, "/api/auth/register", {
    method: "POST",
    body: JSON.stringify({ username: "alice", password: "{{SECRET_w8kq2m5z}}" }),
  });
  check("alice registers", aliceReg.status, 201);
  const aliceCsrf = aliceReg.body?.csrf;
  const bobReg = await call(bob, "/api/auth/register", {
    method: "POST",
    body: JSON.stringify({ username: "bob", password: "{{SECRET_w8kq2m5z}}" }),
  });
  check("bob registers", bobReg.status, 201);

  // The shard directory is created on first host open, which the workspace
  // request itself triggers; seed Alice's file after that first call.
  const empty = await call(alice, "/api/workspace");
  check("alice lists an empty workspace", empty.status, 200);
  check("alice sees no entries", empty.body?.entries?.length, 0);

  const aliceShard = join(dataDir, "users", aliceReg.body.user.id);
  mkdirSync(join(aliceShard, "workspace", "notes"), { recursive: true });
  writeFileSync(join(aliceShard, "workspace", "notes", "plan.md"), "# Plan\nship it\n");
  const bobShard = join(dataDir, "users", bobReg.body.user.id);
  mkdirSync(join(bobShard, "workspace"), { recursive: true });
  writeFileSync(join(bobShard, "workspace", "secret.md"), "bob only\n");

  const listing = await call(alice, "/api/workspace");
  check("alice lists her workspace", listing.status, 200);
  check("alice sees her folder", listing.body?.entries?.[0]?.name, "notes");
  check("the folder is typed as dir", listing.body?.entries?.[0]?.type, "dir");
  check("alice cannot see bob's file", JSON.stringify(listing.body).includes("secret.md"), false);

  const nested = await call(alice, "/api/workspace?path=notes");
  check("alice opens a subfolder", nested.body?.entries?.[0]?.path, "notes/plan.md");

  const file = await call(alice, "/api/workspace/file?path=notes/plan.md");
  check("alice reads her file", file.status, 200);
  check("the file content is exact", file.body?.text, "# Plan\nship it\n");
  check("the byte count is reported", file.body?.bytes, 15);

  const traversal = await call(alice, "/api/workspace/file?path=../../auth.sqlite");
  check("traversal is a 400", traversal.status, 400);
  check("traversal is not leaked", String(traversal.body?.error).includes("escapes"), true);

  const absolute = await call(alice, "/api/workspace?path=C:%5CWindows");
  check("absolute paths are a 400", absolute.status, 400);

  const missing = await call(alice, "/api/workspace/file?path=nope.md");
  check("a missing file is a 404", missing.status, 404);

  const bobFile = await call(bob, "/api/workspace/file?path=notes/plan.md");
  check("bob cannot read alice's file", bobFile.status, 404);

  const bobListing = await call(bob, "/api/workspace");
  check("bob sees only his own workspace", bobListing.body?.entries?.[0]?.name, "secret.md");

  const written = await call(alice, "/api/workspace/file", {
    method: "PUT",
    csrf: aliceCsrf,
    body: JSON.stringify({ path: "notes/todo.md", text: "- ship\n- rest\n" }),
  });
  check("alice creates a file from the browser", written.status, 200);
  check("the response says it was created", written.body?.file?.created, true);

  const reread = await call(alice, "/api/workspace/file?path=notes/todo.md");
  check("the new file reads back exactly", reread.body?.text, "- ship\n- rest\n");

  const overwritten = await call(alice, "/api/workspace/file", {
    method: "PUT",
    csrf: aliceCsrf,
    body: JSON.stringify({ path: "notes/todo.md", text: "done\n" }),
  });
  check("an existing file is updated, not recreated", overwritten.body?.file?.created, false);

  const noCsrf = await call(alice, "/api/workspace/file", {
    method: "PUT",
    body: JSON.stringify({ path: "notes/evil.md", text: "x" }),
  });
  check("a write without CSRF is refused", noCsrf.status, 403);

  const writeTraversal = await call(alice, "/api/workspace/file", {
    method: "PUT",
    csrf: aliceCsrf,
    body: JSON.stringify({ path: "../escape.md", text: "x" }),
  });
  check("a write cannot escape the workspace", writeTraversal.status, 400);

  const bobOverwrite = await call(bob, "/api/workspace/file", {
    method: "PUT",
    csrf: bobReg.body?.csrf,
    body: JSON.stringify({ path: "notes/plan.md", text: "bob was here" }),
  });
  check("bob's write lands in his own shard", bobOverwrite.status, 200);
  const alicePlan = await call(alice, "/api/workspace/file?path=notes/plan.md");
  check("alice's file is unchanged", alicePlan.body?.text, "# Plan\nship it\n");

  const renamed = await call(alice, "/api/workspace/move", {
    method: "POST",
    csrf: aliceCsrf,
    body: JSON.stringify({ from: "notes/todo.md", to: "notes/done.md" }),
  });
  check("alice renames a file", renamed.status, 200);
  check("the rename reports the new path", renamed.body?.to, "notes/done.md");
  const oldPath = await call(alice, "/api/workspace/file?path=notes/todo.md");
  check("the old path is gone", oldPath.status, 404);
  const newPath = await call(alice, "/api/workspace/file?path=notes/done.md");
  check("the new path keeps the content", newPath.body?.text, "done\n");

  const renameClash = await call(alice, "/api/workspace/move", {
    method: "POST",
    csrf: aliceCsrf,
    body: JSON.stringify({ from: "notes/done.md", to: "notes/plan.md" }),
  });
  check("a rename cannot overwrite a file", renameClash.status, 400);

  const bobRename = await call(bob, "/api/workspace/move", {
    method: "POST",
    csrf: bobReg.body?.csrf,
    body: JSON.stringify({ from: "notes/done.md", to: "stolen.md" }),
  });
  check("bob cannot rename alice's file", bobRename.status, 404);

  const notEmpty = await call(alice, "/api/workspace/file?path=notes&recursive=false", {
    method: "DELETE",
    csrf: aliceCsrf,
  });
  check("a populated folder is not deleted implicitly", notEmpty.status, 400);

  const deleted = await call(alice, "/api/workspace/file?path=notes/done.md", {
    method: "DELETE",
    csrf: aliceCsrf,
  });
  check("alice deletes a file", deleted.status, 200);
  check("the deleted file is gone", (await call(alice, "/api/workspace/file?path=notes/done.md")).status, 404);

  const noDeleteCsrf = await call(alice, "/api/workspace/file?path=notes/plan.md", { method: "DELETE" });
  check("a delete without CSRF is refused", noDeleteCsrf.status, 403);

  const bobDelete = await call(bob, "/api/workspace/file?path=notes/plan.md", {
    method: "DELETE",
    csrf: bobReg.body?.csrf,
  });
  check("bob deletes only his own copy", bobDelete.status, 200);
  check(
    "alice's file survives bob's delete",
    (await call(alice, "/api/workspace/file?path=notes/plan.md")).body?.text,
    "# Plan\nship it\n",
  );

  const search = await call(alice, "/api/workspace/search?q=SHIP");
  check("a file search finds a line", search.status, 200);
  check("the match reports its file", search.body?.matches?.[0]?.path, "notes/plan.md");
  check("the match reports its line", search.body?.matches?.[0]?.line, 2);

  const scopedSearch = await call(alice, "/api/workspace/search?q=ship&path=notes");
  check("a search can be scoped to a folder", scopedSearch.body?.matches?.length, 1);

  const emptySearch = await call(alice, "/api/workspace/search?q=");
  check("an empty search is a 400", emptySearch.status, 400);

  const searchTraversal = await call(alice, "/api/workspace/search?q=secret&path=..");
  check("a search cannot leave the workspace", searchTraversal.status, 400);

  const bobSearch = await call(bob, "/api/workspace/search?q=ship");
  check("bob's search cannot see alice's files", bobSearch.body?.matches?.length, 0);

  // Archiving must be reversible: the PATCH route already supported
  // `archived: false`, but the sidebar had no way back.
  const chat = await call(alice, "/api/conversations", {
    method: "POST",
    csrf: aliceCsrf,
    body: JSON.stringify({ title: "Archive me" }),
  });
  const chatId = chat.body?.conversation?.id;
  await call(alice, `/api/conversations/${chatId}`, {
    method: "PATCH",
    csrf: aliceCsrf,
    body: JSON.stringify({ archived: true }),
  });
  const afterArchive = await call(alice, "/api/conversations");
  check(
    "an archived chat leaves the active list",
    afterArchive.body.conversations.filter((item) => !item.archived).some((item) => item.id === chatId),
    false,
  );
  await call(alice, `/api/conversations/${chatId}`, {
    method: "PATCH",
    csrf: aliceCsrf,
    body: JSON.stringify({ archived: false }),
  });
  const afterRestore = await call(alice, "/api/conversations");
  check(
    "a restored chat comes back",
    afterRestore.body.conversations.filter((item) => !item.archived).some((item) => item.id === chatId),
    true,
  );
} catch (error) {
  console.error("Workspace test failed:", error.message);
  console.error(log.slice(-2000));
  process.exitCode = 1;
} finally {
  child.kill();
  await new Promise((resolve) => setTimeout(resolve, 600));
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(piDir, { recursive: true, force: true });
  const failed = results.filter((result) => !result.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  if (failed.length > 0) {
    console.log(`failed: ${failed.map((result) => result.name).join(", ")}`);
    process.exitCode = 1;
  }
}
