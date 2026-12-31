import { NextResponse } from "next/server";
import { authenticateApi } from "@/lib/api-auth";
import { scopeFromParams } from "@/lib/api-v1";
import { searchRecords } from "@/lib/search";

export const runtime = "nodejs";

export async function GET(request: Request) {
  const { caller, error } = await authenticateApi(request);
  if (error) return error;
  const params = new URL(request.url).searchParams;
  if (!params.get("q")?.trim()) return NextResponse.json({ error: "Query parameter 'q' is required." }, { status: 400 });
  return NextResponse.json(await searchRecords(caller, params.get("q"), scopeFromParams(params), params.get("limit") ?? 20), { headers: { "Cache-Control": "no-store" } });
}

export async function POST(request: Request) {
  const { caller, error } = await authenticateApi(request);
  if (error) return error;
  const body = await request.json().catch(() => ({})) as Record<string, unknown>;
  if (typeof body.query !== "string" || !body.query.trim()) return NextResponse.json({ error: "'query' is required." }, { status: 400 });
  return NextResponse.json(await searchRecords(caller, body.query, body, body.limit ?? 20));
}
