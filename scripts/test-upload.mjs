/**
 * End-to-end upload test.
 *
 * The drag-and-drop path is only real if the received bytes land in the
 * workspace, keep their name, and come back readable through the same file API
 * the agent uses. This boots a server, registers, posts a multipart body the
 * way the browser's FormData does, and reads the file back.
 *
 * Run:  node --import tsx scripts/test-upload.mjs
 */
import { createNovaHarness } from "./lib/nova-harness.mjs";

const h = await createNovaHarness({
  prefix: "nova-upload",
  env: {
    NOVA_PROVIDER: "openai",
    NOVA_MODEL: "test-model",
    NOVA_API_KEY: "{{SECRET_upl9a2kf}}",
  },
});
const { check } = h;

try {
  await h.start();

  const owner = h.newSession();
  const registered = await owner.call("/api/auth/register", {
    method: "POST",
    body: JSON.stringify({ username: "owner", password: "{{SECRET_upl3b8zq}}" }),
  });
  check("owner registers", registered.status, 201);
  const csrf = registered.body?.csrf;

  const text = "pricing landed at 12% annual";
  const form = new FormData();
  form.append("path", "uploads/2026-12-09/pricing.txt");
  form.append("file", new Blob([text], { type: "text/plain" }), "pricing.txt");
  const uploaded = await owner.call( "/api/workspace/upload", { method: "POST", csrf, body: form });
  check("the drop is accepted", uploaded.status, 201);
  check("the file keeps its name", uploaded.body?.name, "pricing.txt");
  check("the path is workspace-relative", uploaded.body?.path, "uploads/2026-12-09/pricing.txt");
  check("the bytes are counted", uploaded.body?.bytes, text.length);

  const read = await owner.call( "/api/workspace/file?path=uploads/2026-12-09/pricing.txt");
  check("the file reads back through the agent API", read.status, 200);
  check("the content is intact", read.body?.text, text);

  // A dropped binary must not be treated as text.
  const binary = new Uint8Array([0, 1, 2, 3, 255]);
  const binaryForm = new FormData();
  binaryForm.append("path", "uploads/2026-12-09/blob.bin");
  binaryForm.append("file", new Blob([binary]), "blob.bin");
  const binUpload = await owner.call( "/api/workspace/upload", { method: "POST", csrf, body: binaryForm });
  check("a binary drop is accepted", binUpload.status, 201);
  check("binary content is not echoed as text", binUpload.body?.text, undefined);

  // Path traversal is refused at the containment boundary.
  const escape = new FormData();
  escape.append("path", "../outside.txt");
  escape.append("file", new Blob(["x"]), "outside.txt");
  const escaped = await owner.call( "/api/workspace/upload", { method: "POST", csrf, body: escape });
  check("a traversal path is refused", escaped.status, 400);

  // Without a path the request is incomplete, not a silent default.
  const noPath = new FormData();
  noPath.append("file", new Blob(["x"]), "x.txt");
  const missing = await owner.call( "/api/workspace/upload", { method: "POST", csrf, body: noPath });
  check("a drop without a path is refused", missing.status, 400);
} catch (error) {
  console.error("UPLOAD TEST CRASHED", error);
  h.results.push({ name: "test run", ok: false });
} finally {
  await h.stop();
}