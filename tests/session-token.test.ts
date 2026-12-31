import assert from "node:assert/strict";
import test from "node:test";
import { createSessionToken, verifySessionToken } from "../src/lib/session-token.ts";

const secret = Buffer.from("test-secret-test-secret-test-secret-0123");
const now = Date.UTC(2026, 11, 30);

test("signed session round-trips", () => {
  const token = createSessionToken("user-a", "workspace-b", now, secret);
  assert.deepEqual(verifySessionToken(token, now + 1000, secret), { userId: "user-a", workspaceId: "workspace-b" });
});

test("forged, tampered, legacy and expired sessions are rejected", () => {
  const token = createSessionToken("user-a", "workspace-b", now, secret);
  const [, workspace, expires, signature] = token.split(".");
  const swapped = `${Buffer.from("user-admin").toString("base64url")}.${workspace}.${expires}.${signature}`;
  assert.equal(verifySessionToken(swapped, now, secret), null);
  assert.equal(verifySessionToken("user-admin:workspace-northstar", now, secret), null);
  assert.equal(verifySessionToken(token, now, Buffer.from("another-secret-another-secret-another")), null);
  assert.equal(verifySessionToken(token, now + 9 * 3600 * 1000, secret), null);
});
