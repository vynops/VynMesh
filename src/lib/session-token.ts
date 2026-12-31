import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

export const SESSION_COOKIE = "vynmesh_session";
export const SESSION_MAX_AGE_SECONDS = 60 * 60 * 8;

let cachedSecret: Buffer | undefined;

function sessionSecret() {
  if (cachedSecret) return cachedSecret;
  const fromEnv = process.env.VYNMESH_SESSION_SECRET;
  if (fromEnv && fromEnv.length >= 32) return (cachedSecret = Buffer.from(fromEnv, "utf8"));
  if (fromEnv) throw new Error("VYNMESH_SESSION_SECRET must be at least 32 characters.");
  // No configured secret: persist a random one next to the database so restarts keep sessions valid.
  const dir = path.join(process.cwd(), "data");
  const file = path.join(dir, ".session-secret");
  if (existsSync(file)) {
    const stored = readFileSync(file, "utf8").trim();
    if (stored.length >= 32) return (cachedSecret = Buffer.from(stored, "utf8"));
  }
  mkdirSync(dir, { recursive: true });
  const generated = randomBytes(48).toString("base64url");
  writeFileSync(file, generated, { encoding: "utf8", mode: 0o600 });
  return (cachedSecret = Buffer.from(generated, "utf8"));
}

function sign(payload: string, secret: Buffer) {
  return createHmac("sha256", secret).update(payload).digest("base64url");
}

export function createSessionToken(userId: string, workspaceId: string, now = Date.now(), secret = sessionSecret()) {
  const expires = Math.floor(now / 1000) + SESSION_MAX_AGE_SECONDS;
  const payload = `${Buffer.from(userId).toString("base64url")}.${Buffer.from(workspaceId).toString("base64url")}.${expires}`;
  return `${payload}.${sign(payload, secret)}`;
}

export function verifySessionToken(token: string | undefined, now = Date.now(), secret = sessionSecret()) {
  if (!token) return null;
  const parts = token.split(".");
  if (parts.length !== 4) return null;
  const [userPart, workspacePart, expiresPart, signature] = parts;
  const expected = Buffer.from(sign(`${userPart}.${workspacePart}.${expiresPart}`, secret));
  const given = Buffer.from(signature);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  const expires = Number(expiresPart);
  if (!Number.isFinite(expires) || expires * 1000 <= now) return null;
  const userId = Buffer.from(userPart, "base64url").toString("utf8");
  const workspaceId = Buffer.from(workspacePart, "base64url").toString("utf8");
  if (!userId || !workspaceId) return null;
  return { userId, workspaceId };
}

export function sessionCookieOptions() {
  return { httpOnly: true, sameSite: "lax" as const, secure: process.env.NODE_ENV === "production", path: "/", maxAge: SESSION_MAX_AGE_SECONDS };
}
