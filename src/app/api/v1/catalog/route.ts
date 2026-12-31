import { NextResponse } from "next/server";
import { authenticateApi } from "@/lib/api-auth";
import { buildCatalog } from "@/lib/catalog";
import { getDb } from "@/lib/db";

export const runtime = "nodejs";

export async function GET(request: Request) {
  const { caller, error } = await authenticateApi(request);
  if (error) return error;
  return NextResponse.json({ sources: await buildCatalog(await getDb(), caller.workspaceId, caller.role, caller.email) }, { headers: { "Cache-Control": "no-store" } });
}
