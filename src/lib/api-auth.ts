import { NextResponse } from "next/server";
import { bearerToken, verifyApiToken } from "@/lib/api-tokens";
import { requireSession, type Session } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { checkRateLimit, clientKey } from "@/lib/rate-limit";

export type ApiCaller = Session & { email: string; via: "token" | "session" };
type Result = { caller: ApiCaller; error?: undefined } | { caller?: undefined; error: NextResponse };

/** Bearer API token first (for scripts, agents and MCP), then the browser session cookie. */
export async function authenticateApi(request: Request, options: { limit?: number; allowSession?: boolean } = {}): Promise<Result> {
  const token = bearerToken(request);
  let caller: ApiCaller | null = null;
  if (token) {
    const principal = await verifyApiToken(await getDb(), token);
    if (!principal) return { error: NextResponse.json({ error: "Invalid or expired API token." }, { status: 401, headers: { "WWW-Authenticate": "Bearer" } }) };
    caller = { userId: principal.userId, workspaceId: principal.workspaceId, role: principal.role, email: principal.email, via: "token" };
  } else if (options.allowSession !== false) {
    try { const session = await requireSession(); caller = { ...session, email: session.email ?? "", via: "session" }; } catch { /* handled below */ }
  }
  if (!caller) return { error: NextResponse.json({ error: "Authentication required. Send an API token as 'Authorization: Bearer vm_…'." }, { status: 401, headers: { "WWW-Authenticate": "Bearer" } }) };
  if (!await checkRateLimit(`api:${caller.userId}:${caller.via === "token" ? "token" : clientKey(request)}`, options.limit ?? 120, 60_000)) return { error: NextResponse.json({ error: "Rate limit exceeded. Try again in a minute." }, { status: 429, headers: { "Retry-After": "60" } }) };
  return { caller };
}
