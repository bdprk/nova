import assert from "node:assert/strict";
import http from "node:http";
import { describe, it } from "node:test";
import { assertSafeSandboxConfig, isLoopbackHost } from "./config.ts";
import { assertAllowedUrl, isPrivateAddress, pinnedGet } from "./net/ssrf.ts";
import { deriveMicrosandboxName } from "./sandbox/microsandbox.ts";

describe("P0 security hardening", () => {
  it("derives distinct, workspace-scoped microsandbox names", () => {
    const a = deriveMicrosandboxName("/srv/nova/users/alice/workspace");
    const b = deriveMicrosandboxName("/srv/nova/users/bob/workspace");
    assert.notEqual(a, "nova");
    assert.notEqual(b, "nova");
    assert.notEqual(a, b);
    assert.match(a, /^nova-[a-f0-9]{12}$/);
    assert.equal(a, deriveMicrosandboxName("/srv/nova/users/alice/workspace"));
  });

  it("blocks local sandbox mode on all hosts unless explicitly allowed", () => {
    assert.equal(isLoopbackHost("127.0.0.1"), true);
    assert.equal(isLoopbackHost("localhost"), true);
    assert.equal(isLoopbackHost("::1"), true);
    assert.equal(isLoopbackHost("0.0.0.0"), false);

    assert.throws(
      () => assertSafeSandboxConfig("127.0.0.1", "local", false),
      /Refusing to start with NOVA_SANDBOX=local/,
    );
    assert.throws(
      () => assertSafeSandboxConfig("0.0.0.0", "local", false),
      /Refusing to start with NOVA_SANDBOX=local/,
    );
    assert.doesNotThrow(() => assertSafeSandboxConfig("0.0.0.0", "docker", false));
    assert.doesNotThrow(() => assertSafeSandboxConfig("0.0.0.0", "none", false));
    assert.doesNotThrow(() => assertSafeSandboxConfig("127.0.0.1", "local", true));
  });

  it("pinnedGet follows redirects and blocks private targets", async () => {
    const server = http.createServer((req, res) => {
      if (req.url === "/redirect") {
        res.writeHead(302, { location: "/final" });
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("pinned-ok");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    try {
      await assert.rejects(
        () => pinnedGet(new URL(`http://127.0.0.1:${port}/redirect`), { allowPrivate: false }),
        /Private network addresses are blocked/,
      );
      const ok = await pinnedGet(new URL(`http://127.0.0.1:${port}/redirect`), { allowPrivate: true });
      assert.equal(ok.status, 200);
      assert.equal(ok.body.toString("utf8"), "pinned-ok");
      const byName = await pinnedGet(new URL(`http://localhost:${port}/redirect`), { allowPrivate: true });
      assert.equal(byName.status, 200);
      assert.equal(byName.body.toString("utf8"), "pinned-ok");
    } finally {
      server.close();
    }
  });

  it("blocks private, metadata, and IPv4-mapped IPv6 addresses in SSRF guard", async () => {
    assert.equal(isPrivateAddress("127.0.0.1"), true);
    assert.equal(isPrivateAddress("169.254.169.254"), true);
    assert.equal(isPrivateAddress("10.0.0.1"), true);
    assert.equal(isPrivateAddress("::1"), true);
    assert.equal(isPrivateAddress("::ffff:127.0.0.1"), true);
    assert.equal(isPrivateAddress("::ffff:169.254.169.254"), true);
    // Every spelling of an embedded IPv4 literal: the fully expanded mapped
    // form and the IPv4-compatible form used to slip past the guard.
    assert.equal(isPrivateAddress("0:0:0:0:0:ffff:7f00:1"), true);
    assert.equal(isPrivateAddress("0:0:0:0:0:ffff:a9fe:a9fe"), true);
    assert.equal(isPrivateAddress("::127.0.0.1"), true);
    // Public addresses stay reachable, including public IPv6 literals.
    assert.equal(isPrivateAddress("93.184.216.34"), false);
    assert.equal(isPrivateAddress("2606:4700:4700::1111"), false);

    await assert.rejects(
      () => assertAllowedUrl(new URL("http://169.254.169.254/latest/meta-data/"), false),
      /Private network addresses are blocked/,
    );
    await assert.rejects(
      () => assertAllowedUrl(new URL("http://localhost:11434/v1"), false),
      /Private and local hosts are blocked/,
    );
    await assert.rejects(
      () => assertAllowedUrl(new URL("http://metadata.google.internal/"), false),
      /Private and local hosts are blocked/,
    );
    await assert.doesNotReject(() => assertAllowedUrl(new URL("http://127.0.0.1:11434/v1"), true));
  });
});
