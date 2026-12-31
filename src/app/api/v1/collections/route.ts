import { NextResponse } from "next/server";
import { authenticateApi } from "@/lib/api-auth";
import { listCollections } from "@/lib/collections";
import { getDb } from "@/lib/db";

export const runtime = "nodejs";

export async function GET(request: Request) {
  const { caller, error } = await authenticateApi(request);
  if (error) return error;
  return NextResponse.json({ collections: await listCollections(await getDb(), caller.workspaceId, caller.role) }, { headers: { "Cache-Control": "no-store" } });
}
