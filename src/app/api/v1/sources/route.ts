import { NextResponse } from "next/server";
import { authenticateApi } from "@/lib/api-auth";
import { listSourcesForApi } from "@/lib/api-v1";

export const runtime = "nodejs";

export async function GET(request: Request) {
  const { caller, error } = await authenticateApi(request);
  if (error) return error;
  return NextResponse.json({ sources: await listSourcesForApi(caller) }, { headers: { "Cache-Control": "no-store" } });
}
