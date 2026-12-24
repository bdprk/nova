/**
 * Workspace API test.
 *
 * Boots a real server, creates two accounts, drops a file into each account's
 * own workspace directory, and checks that the browser API lists and reads only
 * that account's files, rejects traversal, and never sees the other account.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createNovaHarness } from "./lib/nova-harness.mjs";

const h = await createNovaHarness({
  prefix: "nova-ws-http",
  env: {
    NOVA_PROVIDER: "openai",
    NOVA_MODEL: "test-model",
    NOVA_API_KEY: "test-key",
  },
});
const { check } = h;
const dataDir = h.dataDir;

try {
  await h.start();

  const alice = h.newSession();
  const bob = h.newSession();
  const aliceReg = await alice.call( "/api/auth/register", {
    method: "POST",
    body: JSON.stringify({ username: "alice", password: "{{SECRET_w8kq2m5z}}" }),
  });
  check("alice registers", aliceReg.status, 201);
  const aliceCsrf = aliceReg.body?.csrf;
  const bobReg = await bob.call( "/api/auth/register", {
    method: "POST",
    body: JSON.stringify({ username: "bob", password: "{{SECRET_w8kq2m5z}}" }),
  });
  check("bob registers", bobReg.status, 201);

  // The shard directory is created on first host open, which the workspace
  // request itself triggers; seed Alice's file after that first call.
  const empty = await alice.call( "/api/workspace");
  check("alice lists an empty workspace", empty.status, 200);
  check("alice sees no entries", empty.body?.entries?.length, 0);

  const aliceShard = join(dataDir, "users", aliceReg.body.user.id);
  mkdirSync(join(aliceShard, "workspace", "notes"), { recursive: true });
  writeFileSync(join(aliceShard, "workspace", "notes", "plan.md"), "# Plan\nship it\n");
  const bobShard = join(dataDir, "users", bobReg.body.user.id);
  mkdirSync(join(bobShard, "workspace"), { recursive: true });
  writeFileSync(join(bobShard, "workspace", "secret.md"), "bob only\n");

  const listing = await alice.call( "/api/workspace");
  check("alice lists her workspace", listing.status, 200);
  check("alice sees her folder", listing.body?.entries?.[0]?.name, "notes");
  check("the folder is typed as dir", listing.body?.entries?.[0]?.type, "dir");
  check("alice cannot see bob's file", JSON.stringify(listing.body).includes("secret.md"), false);

  const nested = await alice.call( "/api/workspace?path=notes");
  check("alice opens a subfolder", nested.body?.entries?.[0]?.path, "notes/plan.md");

  const file = await alice.call( "/api/workspace/file?path=notes/plan.md");
  check("alice reads her file", file.status, 200);
  check("the file content is exact", file.body?.text, "# Plan\nship it\n");
  check("the byte count is reported", file.body?.bytes, 15);

  const download = await alice.call( "/api/workspace/download?path=notes/plan.md");
  check("alice downloads her file", download.status, 200);
  check(
    "the folder is not readable as a text file",
    (await alice.call( "/api/workspace/file?path=notes")).status,
    400,
  );
  check("the download is an attachment", String(download.headers.get("content-disposition")).startsWith("attachment;"), true);
  check("the download names the file", String(download.headers.get("content-disposition")).includes('filename="plan.md"'), true);
  check("the download keeps the content", download.body, "# Plan\nship it\n");
  check("the download reports the byte count", Number(download.headers.get("content-length")), 15);

  writeFileSync(join(aliceShard, "workspace", "notes", "chart.bin"), Buffer.from([0x00, 0x01, 0x02, 0x7f]));
  check(
    "a binary file is not readable as text",
    (await alice.call( "/api/workspace/file?path=notes/chart.bin")).status,
    400,
  );
  const binaryDownload = await alice.call( "/api/workspace/download?path=notes/chart.bin");
  check("a binary file downloads", binaryDownload.status, 200);
  check(
    "the binary bytes are exact",
    Buffer.from(binaryDownload.body, "utf8").equals(Buffer.from([0x00, 0x01, 0x02, 0x7f])),
    true,
  );

  writeFileSync(join(aliceShard, "workspace", "notes", "报告 2026.txt"), "ok\n");
  const utf8Download = await alice.call(
    `/api/workspace/download?path=${encodeURIComponent("notes/报告 2026.txt")}`,
  );
  check("a non-ASCII filename downloads", utf8Download.status, 200);
  check(
    "the UTF-8 filename reaches the attachment header",
    String(utf8Download.headers.get("content-disposition")).includes("filename*=UTF-8''"),
    true,
  );

  const traversal = await alice.call( "/api/workspace/file?path=../../auth.sqlite");
  check("traversal is a 400", traversal.status, 400);
  check("traversal is not leaked", String(traversal.body?.error).includes("escapes"), true);

  const absolute = await alice.call( "/api/workspace?path=C:%5CWindows");
  check("absolute paths are a 400", absolute.status, 400);

  const missing = await alice.call( "/api/workspace/file?path=nope.md");
  check("a missing file is a 404", missing.status, 404);

  const downloadTraversal = await alice.call( "/api/workspace/download?path=../../auth.sqlite");
  check("a download cannot escape the workspace", downloadTraversal.status, 400);
  const downloadDirectory = await alice.call( "/api/workspace/download?path=notes");
  check("a folder is not downloadable", downloadDirectory.status, 400);
  const downloadNoPath = await alice.call( "/api/workspace/download");
  check("a download without a path is a 400", downloadNoPath.status, 400);
  const downloadMissing = await alice.call( "/api/workspace/download?path=nope.bin");
  check("a missing download is a 404", downloadMissing.status, 404);
  const anonymousDownload = await h.call( "/api/workspace/download?path=notes/plan.md");
  check("a download requires a session", anonymousDownload.status, 401);

  const bobFile = await bob.call( "/api/workspace/file?path=notes/plan.md");
  check("bob cannot read alice's file", bobFile.status, 404);
  const bobDownload = await bob.call( "/api/workspace/download?path=notes/plan.md");
  check("bob cannot download alice's file", bobDownload.status, 404);

  const bobListing = await bob.call( "/api/workspace");
  check("bob sees only his own workspace", bobListing.body?.entries?.[0]?.name, "secret.md");

  const written = await alice.call( "/api/workspace/file", {
    method: "PUT",
    csrf: aliceCsrf,
    body: JSON.stringify({ path: "notes/todo.md", text: "- ship\n- rest\n" }),
  });
  check("alice creates a file from the browser", written.status, 200);
  check("the response says it was created", written.body?.file?.created, true);

  const reread = await alice.call( "/api/workspace/file?path=notes/todo.md");
  check("the new file reads back exactly", reread.body?.text, "- ship\n- rest\n");

  const overwritten = await alice.call( "/api/workspace/file", {
    method: "PUT",
    csrf: aliceCsrf,
    body: JSON.stringify({ path: "notes/todo.md", text: "done\n" }),
  });
  check("an existing file is updated, not recreated", overwritten.body?.file?.created, false);

  const noCsrf = await alice.call( "/api/workspace/file", {
    method: "PUT",
    body: JSON.stringify({ path: "notes/evil.md", text: "x" }),
  });
  check("a write without CSRF is refused", noCsrf.status, 403);

  const writeTraversal = await alice.call( "/api/workspace/file", {
    method: "PUT",
    csrf: aliceCsrf,
    body: JSON.stringify({ path: "../escape.md", text: "x" }),
  });
  check("a write cannot escape the workspace", writeTraversal.status, 400);

  const bobOverwrite = await bob.call( "/api/workspace/file", {
    method: "PUT",
    csrf: bobReg.body?.csrf,
    body: JSON.stringify({ path: "notes/plan.md", text: "bob was here" }),
  });
  check("bob's write lands in his own shard", bobOverwrite.status, 200);
  const alicePlan = await alice.call( "/api/workspace/file?path=notes/plan.md");
  check("alice's file is unchanged", alicePlan.body?.text, "# Plan\nship it\n");

  const renamed = await alice.call( "/api/workspace/move", {
    method: "POST",
    csrf: aliceCsrf,
    body: JSON.stringify({ from: "notes/todo.md", to: "notes/done.md" }),
  });
  check("alice renames a file", renamed.status, 200);
  check("the rename reports the new path", renamed.body?.to, "notes/done.md");
  const oldPath = await alice.call( "/api/workspace/file?path=notes/todo.md");
  check("the old path is gone", oldPath.status, 404);
  const newPath = await alice.call( "/api/workspace/file?path=notes/done.md");
  check("the new path keeps the content", newPath.body?.text, "done\n");

  const renameClash = await alice.call( "/api/workspace/move", {
    method: "POST",
    csrf: aliceCsrf,
    body: JSON.stringify({ from: "notes/done.md", to: "notes/plan.md" }),
  });
  check("a rename cannot overwrite a file", renameClash.status, 400);

  const bobRename = await bob.call( "/api/workspace/move", {
    method: "POST",
    csrf: bobReg.body?.csrf,
    body: JSON.stringify({ from: "notes/done.md", to: "stolen.md" }),
  });
  check("bob cannot rename alice's file", bobRename.status, 404);

  const notEmpty = await alice.call( "/api/workspace/file?path=notes&recursive=false", {
    method: "DELETE",
    csrf: aliceCsrf,
  });
  check("a populated folder is not deleted implicitly", notEmpty.status, 400);

  const deleted = await alice.call( "/api/workspace/file?path=notes/done.md", {
    method: "DELETE",
    csrf: aliceCsrf,
  });
  check("alice deletes a file", deleted.status, 200);
  check("the deleted file is gone", (await alice.call( "/api/workspace/file?path=notes/done.md")).status, 404);

  const noDeleteCsrf = await alice.call( "/api/workspace/file?path=notes/plan.md", { method: "DELETE" });
  check("a delete without CSRF is refused", noDeleteCsrf.status, 403);

  const bobDelete = await bob.call( "/api/workspace/file?path=notes/plan.md", {
    method: "DELETE",
    csrf: bobReg.body?.csrf,
  });
  check("bob deletes only his own copy", bobDelete.status, 200);
  check(
    "alice's file survives bob's delete",
    (await alice.call( "/api/workspace/file?path=notes/plan.md")).body?.text,
    "# Plan\nship it\n",
  );

  const search = await alice.call( "/api/workspace/search?q=SHIP");
  check("a file search finds a line", search.status, 200);
  check("the match reports its file", search.body?.matches?.[0]?.path, "notes/plan.md");
  check("the match reports its line", search.body?.matches?.[0]?.line, 2);

  const scopedSearch = await alice.call( "/api/workspace/search?q=ship&path=notes");
  check("a search can be scoped to a folder", scopedSearch.body?.matches?.length, 1);

  const emptySearch = await alice.call( "/api/workspace/search?q=");
  check("an empty search is a 400", emptySearch.status, 400);

  const searchTraversal = await alice.call( "/api/workspace/search?q=secret&path=..");
  check("a search cannot leave the workspace", searchTraversal.status, 400);

  const bobSearch = await bob.call( "/api/workspace/search?q=ship");
  check("bob's search cannot see alice's files", bobSearch.body?.matches?.length, 0);

  // Archiving must be reversible: the PATCH route already supported
  // `archived: false`, but the sidebar had no way back.
  const chat = await alice.call( "/api/conversations", {
    method: "POST",
    csrf: aliceCsrf,
    body: JSON.stringify({ title: "Archive me" }),
  });
  const chatId = chat.body?.conversation?.id;
  await alice.call( `/api/conversations/${chatId}`, {
    method: "PATCH",
    csrf: aliceCsrf,
    body: JSON.stringify({ archived: true }),
  });
  const afterArchive = await alice.call( "/api/conversations");
  check(
    "an archived chat leaves the active list",
    afterArchive.body.conversations.filter((item) => !item.archived).some((item) => item.id === chatId),
    false,
  );
  await alice.call( `/api/conversations/${chatId}`, {
    method: "PATCH",
    csrf: aliceCsrf,
    body: JSON.stringify({ archived: false }),
  });
  const afterRestore = await alice.call( "/api/conversations");
  check(
    "a restored chat comes back",
    afterRestore.body.conversations.filter((item) => !item.archived).some((item) => item.id === chatId),
    true,
  );
} catch (error) {
  console.error("Workspace test failed:", error.message);
  console.error(h.log.text.slice(-2000));
  process.exitCode = 1;
} finally {
  await h.stop();
}
