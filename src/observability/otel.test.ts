import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { OtelTracer } from "./otel.ts";

test("OtelTracer stays disabled without endpoint and exports OTLP JSON to local collector", async () => {
  const disabled = new OtelTracer({ endpoint: "" });
  assert.equal(disabled.enabled, false);
  assert.equal(
    await disabled.emit({ name: "noop", startTimeMs: 1000, endTimeMs: 1100 }),
    false,
  );

  const received: unknown[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    req.on("end", () => {
      received.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      res.writeHead(200);
      res.end("ok");
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const tracer = new OtelTracer({
      endpoint: `http://127.0.0.1:${address.port}/v1/traces`,
      serviceName: "nova-test",
    });
    assert.equal(tracer.enabled, true);

    const ok = await tracer.emit({
      name: "tool.run_command",
      startTimeMs: 1_700_000_000_000,
      endTimeMs: 1_700_000_000_250,
      status: "ok",
      attributes: { "tool.name": "run_command", "tool.chars": 128, "tool.spilled": false },
    });
    assert.equal(ok, true);
    assert.equal(received.length, 1);
    const body = received[0] as {
      resourceSpans: Array<{ scopeSpans: Array<{ spans: Array<{ name: string }> }> }>;
    };
    assert.equal(body.resourceSpans[0]?.scopeSpans[0]?.spans[0]?.name, "tool.run_command");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
