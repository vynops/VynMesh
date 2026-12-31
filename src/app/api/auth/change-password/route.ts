import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { recordAudit } from "@/lib/audit-store";
import { getDb } from "@/lib/db";
import { completeInitialPasswordChange } from "@/lib/password-bootstrap";
import { checkRateLimit, clientKey } from "@/lib/rate-limit";
import { SESSION_COOKIE, createSessionToken, sessionCookieOptions } from "@/lib/session-token";

export const runtime = "nodejs";

export async function POST(request: Request) {
  if (!await checkRateLimit(`auth-password-change:${clientKey(request)}`, 10, 60_000)) return NextResponse.json({ error: "Too many attempts. Please wait a moment." }, { status: 429 });
  const token = (await cookies()).get("vynmesh_password_change")?.value;
  if (!token) return NextResponse.json({ error: "Your password-change session expired. Sign in again." }, { status: 401 });

  const body = await request.json().catch(() => ({})) as { password?: string };
  if (!body.password || body.password.length < 8 || body.password.length > 128) return NextResponse.json({ error: "Choose a password between 8 and 128 characters." }, { status: 400 });

  const session = await completeInitialPasswordChange(await getDb(), token, body.password);
  if (!session) {
    const response = NextResponse.json({ error: "Your password-change session expired. Sign in again." }, { status: 401 });
    response.cookies.delete("vynmesh_password_change");
    return response;
  }

  const response = NextResponse.json({ authenticated: true });
  await recordAudit(session.workspaceId, session.userId, "Password changed", "user", session.userId, {}, request);
  response.cookies.set(SESSION_COOKIE, createSessionToken(session.userId, session.workspaceId), sessionCookieOptions());
  response.cookies.delete("vynmesh_password_change");
  return response;
}
