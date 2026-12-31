import { NextResponse } from "next/server";
import { authenticate, requireSession } from "@/lib/auth";
import { recordAudit } from "@/lib/audit-store";
import { getDb } from "@/lib/db";
import { createPasswordChangeToken } from "@/lib/password-bootstrap";
import { checkRateLimit, clientKey } from "@/lib/rate-limit";
import { SESSION_COOKIE, createSessionToken, sessionCookieOptions } from "@/lib/session-token";

export const runtime = "nodejs";

export async function POST(request: Request) {
  if (!await checkRateLimit(`auth:${clientKey(request)}`, 10, 60_000)) return NextResponse.json({ error: "Too many sign-in attempts. Please wait a moment." }, { status: 429 });
  if (process.env.OIDC_ISSUER) return NextResponse.json({ error: "Single sign-on is configured for this workspace. Use /api/auth/login." }, { status: 501 });
  const body = await request.json().catch(() => ({})) as { email?: string; password?: string };
  if (!body.email?.trim() || !body.password) return NextResponse.json({ error: "Email and password are required." }, { status: 400 });
  const user = await authenticate(body.email, body.password);
  if (!user) return NextResponse.json({ error: "Invalid email or password." }, { status: 401 });
  if (user.mustChangePassword) {
    const response = NextResponse.json({ authenticated: true, mustChangePassword: true });
    response.cookies.delete("vynmesh_session");
    response.cookies.set("vynmesh_password_change", await createPasswordChangeToken(await getDb(), user.userId, user.workspaceId), { httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production", path: "/", maxAge: 10 * 60 });
    return response;
  }
  const response = NextResponse.json({ authenticated: true, mustChangePassword: false });
  await recordAudit(user.workspaceId, user.userId, "Signed in", "user", user.userId, {}, request);
  response.cookies.set(SESSION_COOKIE, createSessionToken(user.userId, user.workspaceId), sessionCookieOptions());
  response.cookies.delete("vynmesh_password_change");
  return response;
}

export async function DELETE(request: Request) {
  try { const session = await requireSession(); await recordAudit(session.workspaceId, session.userId, "Signed out", "user", session.userId, {}, request); } catch { /* No active session to audit. */ }
  const response = NextResponse.json({ authenticated: false });
  response.cookies.delete("vynmesh_session");
  response.cookies.delete("vynmesh_password_change");
  return response;
}
