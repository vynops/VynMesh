import { NextResponse } from "next/server";
import { createApiToken, listApiTokens, revokeApiToken } from "@/lib/api-tokens";
import { requireSession } from "@/lib/auth";
import { getDb } from "@/lib/db";

export const runtime = "nodejs";

export async function GET() {
  let session;
  try { session = await requireSession(); } catch { return NextResponse.json({ error: "Authentication required." }, { status: 401 }); }
  return NextResponse.json({ tokens: await listApiTokens(await getDb(), session.workspaceId, session.userId, session.role) }, { headers: { "Cache-Control": "no-store" } });
}

/** Tokens act as the user who created them, with that user's current role. */
export async function POST(request: Request) {
  let session;
  try { session = await requireSession(); } catch { return NextResponse.json({ error: "Authentication required." }, { status: 401 }); }
  const body = await request.json().catch(() => ({})) as { action?: unknown; name?: unknown; expiresInDays?: unknown; tokenId?: unknown };
  const db = await getDb();
  try {
    if (body.action === "revoke" && typeof body.tokenId === "string") {
      await revokeApiToken(db, session.workspaceId, session.userId, session.role, body.tokenId);
      return NextResponse.json({ tokens: await listApiTokens(db, session.workspaceId, session.userId, session.role) });
    }
    const created = await createApiToken(db, session.workspaceId, session.userId, typeof body.name === "string" ? body.name : "", Number(body.expiresInDays ?? 90));
    return NextResponse.json({ token: created.token, tokens: await listApiTokens(db, session.workspaceId, session.userId, session.role) });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "Token request failed." }, { status: 400 });
  }
}
