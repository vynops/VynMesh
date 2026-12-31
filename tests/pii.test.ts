import test from "node:test";
import assert from "node:assert/strict";
import { scanAndRedact } from "../src/lib/pii.ts";

test("redacts an email address and classifies as restricted", () => {
  const result = scanAndRedact("Contact customer at jane.doe@example.com for follow-up.");
  assert.equal(result.classification, "restricted");
  assert.ok(!result.redacted.includes("jane.doe@example.com"));
  assert.ok(result.redacted.includes("[redacted]"));
});

test("leaves plain business text untouched and classifies as internal", () => {
  const result = scanAndRedact("Enterprise customers may request a payment review within 30 days.");
  assert.equal(result.classification, "internal");
  assert.equal(result.redacted, "Enterprise customers may request a payment review within 30 days.");
});

test("does not leak state between successive calls", () => {
  const first = scanAndRedact("Reach me at a@example.com");
  const second = scanAndRedact("No contact details here.");
  assert.equal(first.classification, "restricted");
  assert.equal(second.classification, "internal");
});
