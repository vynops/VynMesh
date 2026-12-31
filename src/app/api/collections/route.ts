import { NextResponse } from "next/server";
import { canManageSources, requireSession } from "@/lib/auth";
import { deleteCollection, listCollections, saveCollection } from "@/lib/collections";
import { getDb } from "@/lib/db";

export const runtime = "nodejs";

export async function GET() {
  let session;
  try { session = await requireSession(); } catch { return NextResponse.json({ error: "Authentication required." }, { status: 401 }); }
  return NextResponse.json({ collections: await listCollections(await getDb(), session.workspaceId, session.role) }, { headers: { "Cache-Control": "no-store" } });
}

export async function POST(request: Request) {
  let session;
  try { session = await requireSession(); } catch { return NextResponse.json({ error: "Authentication required." }, { status: 401 }); }
  if (!canManageSources(session.role)) return NextResponse.json({ error: "Managing collections requires an administrator role." }, { status: 403 });
  const body = await request.json().catch(() => ({})) as { action?: unknown; id?: unknown; name?: unknown; description?: unknown; sourceIds?: unknown };
  const db = await getDb();
  try {
    if (body.action === "delete" && typeof body.id === "string") await deleteCollection(db, session.workspaceId, session.userId, body.id);
    else await saveCollection(db, session.workspaceId, session.userId, { id: typeof body.id === "string" && body.id ? body.id : undefined, name: typeof body.name === "string" ? body.name : "", description: typeof body.description === "string" ? body.description : "", sourceIds: Array.isArray(body.sourceIds) ? body.sourceIds.filter((id): id is string => typeof id === "string") : [] });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not save the collection.";
    return NextResponse.json({ error: /UNIQUE/.test(message) ? "A collection with that name already exists." : message }, { status: 400 });
  }
  return NextResponse.json({ collections: await listCollections(db, session.workspaceId, session.role) });
}
