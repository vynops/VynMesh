import { NextResponse } from "next/server";
import { canManageSources, requireSession } from "@/lib/auth";
import { getAiUsageSummary } from "@/lib/ai-usage";
import { getDb } from "@/lib/db";

export const runtime = "nodejs";

export async function GET() {
  let session;
  try { session = await requireSession(); }
  catch { return NextResponse.json({ error: "Authentication required." }, { status: 401 }); }
  if (!canManageSources(session.role)) return NextResponse.json({ error: "AI usage requires an administrator role." }, { status: 403 });
  try {
    return NextResponse.json(await getAiUsageSummary(await getDb(), session.workspaceId), { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    console.error("Could not load AI usage:", error);
    return NextResponse.json({ error: "Could not load AI usage." }, { status: 500 });
  }
}
