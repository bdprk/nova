import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { sendJson } from "./http.ts";

async function withServer(run: (base: string) => Promise<void>): Promise<void> {
  const server: Server = createServer((req, res) => {
    sendJson(res, 200, { echo: "x".repeat(2_000), path: req.url });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    await run(`http://127.0.0.1:${port}`);
  } finally {
    server.close();
  }
}

test("large JSON responses are gzipped when the client accepts it", async () => {
  await withServer(async (base) => {
    const response = await fetch(base, { headers: { "accept-encoding": "gzip" } });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-encoding"), "gzip");
    assert.equal(response.headers.get("vary"), "accept-encoding");
    // fetch decodes the body for us; the JSON must still be intact.
    const body = (await response.json()) as { echo: string; path: string };
    assert.equal(body.echo.length, 2_000);
  });
});

test("small responses stay uncompressed", async () => {
  const server: Server = createServer((_req, res) => sendJson(res, 200, { ok: true }));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    const response = await fetch(`http://127.0.0.1:${port}`, { headers: { "accept-encoding": "gzip" } });
    assert.equal(response.headers.get("content-encoding"), null);
    assert.deepEqual(await response.json(), { ok: true });
  } finally {
    server.close();
  }
});
