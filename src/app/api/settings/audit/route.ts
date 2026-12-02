import { NextResponse } from "next/server";
import { canManageSources, requireSession } from "@/lib/auth";
import { listAuditEvents } from "@/lib/audit-store";

export const runtime = "nodejs";

export async function GET(request: Request) {
  let session;
  try { session = await requireSession(); }
  catch { return NextResponse.json({ error: "Sign in to view the audit log." }, { status: 401 }); }
  if (!canManageSources(session.role)) return NextResponse.json({ error: "The audit log requires an administrator role." }, { status: 403 });
  const requested = Number.parseInt(new URL(request.url).searchParams.get("limit") ?? "200", 10);
  const limit = Number.isFinite(requested) ? Math.min(500, Math.max(1, requested)) : 200;
  return NextResponse.json(listAuditEvents(session.workspaceId, limit));
}
