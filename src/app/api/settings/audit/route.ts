import { NextResponse } from "next/server";
import { canManageSources, requireSession } from "@/lib/auth";
import { listAuditEvents, recordAudit } from "@/lib/audit-store";
import { getDb } from "@/lib/db";
import { auditToCsv, listAuditForExport } from "@/lib/governance";

export const runtime = "nodejs";

export async function GET(request: Request) {
  let session;
  try { session = await requireSession(); }
  catch { return NextResponse.json({ error: "Sign in to view the audit log." }, { status: 401 }); }
  if (!canManageSources(session.role)) return NextResponse.json({ error: "The audit log requires an administrator role." }, { status: 403 });
  const params = new URL(request.url).searchParams;
  const format = params.get("format");
  if (format === "csv" || format === "json") {
    const from = parseDay(params.get("from"));
    const to = parseDay(params.get("to"), 1);
    if (from === null || to === null) return NextResponse.json({ error: "Dates must use YYYY-MM-DD." }, { status: 400 });
    const rows = await listAuditForExport(await getDb(), session.workspaceId, from, to);
    await recordAudit(session.workspaceId, session.userId, "Audit log exported", "audit", null, { format, from: params.get("from"), to: params.get("to"), rows: rows.length }, request);
    const stamp = new Date().toISOString().slice(0, 10);
    if (format === "json") return new NextResponse(JSON.stringify(rows.map((row) => ({ ...row, details: safeJson(row.details) })), null, 2), { headers: { "Content-Type": "application/json; charset=utf-8", "Content-Disposition": `attachment; filename="vynmesh-audit-${stamp}.json"`, "Cache-Control": "no-store" } });
    return new NextResponse(auditToCsv(rows), { headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="vynmesh-audit-${stamp}.csv"`, "Cache-Control": "no-store" } });
  }
  const requested = Number.parseInt(params.get("limit") ?? "200", 10);
  const limit = Number.isFinite(requested) ? Math.min(500, Math.max(1, requested)) : 200;
  return NextResponse.json(await listAuditEvents(session.workspaceId, limit));
}

/** Returns undefined when absent, null when malformed, else a UTC SQLite timestamp (optionally shifted by whole days). */
function parseDay(value: string | null, addDays = 0) {
  if (!value) return undefined;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(`${value}T00:00:00Z`))) return null;
  return new Date(Date.parse(`${value}T00:00:00Z`) + addDays * 86_400_000).toISOString().slice(0, 19).replace("T", " ");
}

function safeJson(value: string) { try { return JSON.parse(value); } catch { return value; } }
