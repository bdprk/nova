import assert from "node:assert/strict";
import test from "node:test";

// bot-faces.js is a plain browser script that attaches itself to globalThis
// outside a window, so a dynamic import is enough to exercise the sink.
await import("../web/bot-faces.js");
const faces = (globalThis as unknown as { NovaFaces: {
  faceSvg: (shape: string, color?: string) => string;
  safePaint: (value: unknown, fallback: string) => string;
} }).NovaFaces;

test("safePaint only lets hex colours through", () => {
  assert.equal(faces.safePaint("#2563eb", "#111111"), "#2563eb");
  assert.equal(faces.safePaint("abc", "#111111"), "abc");
  assert.equal(faces.safePaint('red;"onload=alert(1)', "#111111"), "#111111");
  assert.equal(faces.safePaint('"><script>alert(1)</script>', "#111111"), "#111111");
  assert.equal(faces.safePaint(undefined, "#111111"), "#111111");
});

test("faceSvg never reflects an unvalidated colour into markup", () => {
  const evil = 'red" style="background:url(x)" data-x="';
  const svg = faces.faceSvg("nova", evil);
  assert.ok(!svg.includes(evil));
  assert.ok(!svg.includes("data-x"));
  // The fallback face colour keeps the avatar usable.
  assert.ok(svg.includes("#3b93f0"));
  const good = faces.faceSvg("nova", "#ff0000");
  assert.ok(good.includes("#ff0000"));
});
