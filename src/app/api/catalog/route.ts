import { NextResponse } from "next/server";
import { canManageSources, requireSession } from "@/lib/auth";
import { buildCatalog, setSourceDescription } from "@/lib/catalog";
import { getDb } from "@/lib/db";
import { accessibleSourceIds } from "@/lib/governance";

export const runtime = "nodejs";

export async function GET() {
  let session;
  try { session = await requireSession(); }
  catch { return NextResponse.json({ error: "Sign in to view the catalog." }, { status: 401 }); }
  return NextResponse.json({ sources: await buildCatalog(await getDb(), session.workspaceId, session.role, session.email) }, { headers: { "Cache-Control": "no-store" } });
}

export async function POST(request: Request) {
  let session;
  try { session = await requireSession(); }
  catch { return NextResponse.json({ error: "Sign in to edit the catalog." }, { status: 401 }); }
  if (!canManageSources(session.role)) return NextResponse.json({ error: "Editing descriptions requires an administrator role." }, { status: 403 });
  const body = await request.json().catch(() => ({})) as { sourceId?: unknown; description?: unknown };
  if (typeof body.sourceId !== "string" || typeof body.description !== "string") return NextResponse.json({ error: "sourceId and description are required." }, { status: 400 });
  const db = await getDb();
  if (!(await accessibleSourceIds(db, session.workspaceId, session.role)).includes(body.sourceId) || !await setSourceDescription(db, session.workspaceId, session.userId, body.sourceId, body.description)) return NextResponse.json({ error: "Source not found." }, { status: 404 });
  return NextResponse.json({ sources: await buildCatalog(db, session.workspaceId, session.role, session.email) });
}
