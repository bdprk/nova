import assert from "node:assert/strict";
import { test } from "node:test";
import { RateLimiter } from "./util.ts";

test("a chat gets a burst, then is throttled", () => {
  const limiter = new RateLimiter(6, 20);
  const now = 1_000_000;
  for (let index = 0; index < 6; index += 1) {
    assert.equal(limiter.allow("telegram:1", now), true, `burst message ${index}`);
  }
  assert.equal(limiter.allow("telegram:1", now), false);
});

test("tokens refill over time at the configured rate", () => {
  const limiter = new RateLimiter(2, 60);
  const now = 1_000_000;
  assert.equal(limiter.allow("k", now), true);
  assert.equal(limiter.allow("k", now), true);
  assert.equal(limiter.allow("k", now), false);
  // 60 per minute is one per second.
  assert.equal(limiter.allow("k", now + 1_000), true);
  assert.equal(limiter.allow("k", now + 1_000), false);
  assert.equal(limiter.allow("k", now + 2_000), true);
});

test("each chat has its own bucket", () => {
  const limiter = new RateLimiter(1, 1);
  const now = 1_000_000;
  assert.equal(limiter.allow("telegram:a", now), true);
  assert.equal(limiter.allow("telegram:a", now), false);
  assert.equal(limiter.allow("telegram:b", now), true);
});

test("refill never exceeds the burst capacity", () => {
  const limiter = new RateLimiter(3, 60);
  const now = 1_000_000;
  assert.equal(limiter.allow("k", now), true);
  // A long idle period must not accumulate an unbounded balance.
  assert.equal(limiter.allow("k", now + 3_600_000), true);
  assert.equal(limiter.allow("k", now + 3_600_000), true);
  assert.equal(limiter.allow("k", now + 3_600_000), true);
  assert.equal(limiter.allow("k", now + 3_600_000), false);
});
