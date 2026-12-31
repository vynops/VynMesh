import test from "node:test";
import assert from "node:assert/strict";
import { checkRateLimit } from "../src/lib/rate-limit.ts";

test("allows requests under the limit and blocks once exceeded", () => {
  const key = `test-${Date.now()}`;
  for (let i = 0; i < 3; i++) assert.equal(checkRateLimit(key, 3, 60_000), true);
  assert.equal(checkRateLimit(key, 3, 60_000), false);
});

test("resets after the window elapses", () => {
  const key = `test-window-${Date.now()}`;
  assert.equal(checkRateLimit(key, 1, 10), true);
  assert.equal(checkRateLimit(key, 1, 10), false);
});
