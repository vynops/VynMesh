import assert from "node:assert/strict";
import { createSign, generateKeyPairSync } from "node:crypto";
import test from "node:test";
import { verifyIdToken } from "../src/lib/oidc.ts";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "k1", use: "sig" };
const ISSUER = "https://idp.example";
const NOW = 1_800_000_000;

function sign(claims: Record<string, unknown>, header: Record<string, unknown> = { alg: "RS256", kid: "k1" }) {
  const input = `${Buffer.from(JSON.stringify(header)).toString("base64url")}.${Buffer.from(JSON.stringify(claims)).toString("base64url")}`;
  return `${input}.${createSign("RSA-SHA256").update(input).sign(privateKey).toString("base64url")}`;
}

const base = { iss: ISSUER, aud: "client", sub: "abc", exp: NOW + 300, iat: NOW, nonce: "n1", email: "Ana@Corp.com", email_verified: true };
const verify = (token: string, options: Parameters<typeof verifyIdToken>[4] = { nonce: "n1", now: NOW }) => verifyIdToken(token, ISSUER, "client", "https://idp.example/jwks", options);

test("OIDC ID tokens are fully validated", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({ keys: [jwk] })));
  assert.deepEqual(await verify(sign(base)), { sub: "abc", email: "ana@corp.com", name: undefined });
  assert.equal((await verify(sign(base), { nonce: "n1", now: NOW, allowedDomains: ["corp.com"] })).sub, "abc");

  const rejects: Array<[Record<string, unknown>, RegExp, Parameters<typeof verifyIdToken>[4]?]> = [
    [{ ...base, exp: undefined }, /expired/],
    [{ ...base, exp: NOW - 120 }, /expired/],
    [{ ...base, nbf: NOW + 600 }, /not valid yet/],
    [{ ...base, iss: "https://evil.example" }, /issuer/],
    [{ ...base, aud: "other" }, /audience/],
    [{ ...base, aud: ["client", "other"], azp: "other" }, /authorized party/],
    [{ ...base, nonce: "replayed" }, /nonce/],
    [{ ...base, email_verified: false }, /not verified/],
    [base, /domain/, { nonce: "n1", now: NOW, allowedDomains: ["vynmesh.io"] }],
  ];
  for (const [claims, pattern, options] of rejects) await assert.rejects(verify(sign(claims), options), pattern);

  await assert.rejects(verify(sign(base, { alg: "none", kid: "k1" })), /RS256/);
  await assert.rejects(verify(sign(base, { alg: "RS256", kid: "unknown" })), /Signing key not found/);
  const [h, , s] = sign(base).split(".");
  await assert.rejects(verify(`${h}.${Buffer.from(JSON.stringify({ ...base, sub: "admin" })).toString("base64url")}.${s}`), /signature is invalid/);
});
