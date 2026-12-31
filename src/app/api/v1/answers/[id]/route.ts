import { NextResponse } from "next/server";
import { authenticateApi } from "@/lib/api-auth";
import { getInvestigation } from "@/lib/mesh-store";

export const runtime = "nodejs";

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { caller, error } = await authenticateApi(request);
  if (error) return error;
  const { id } = await params;
  const answer = await getInvestigation(caller.workspaceId, caller.role, caller.email, id);
  if (!answer) return NextResponse.json({ error: "Answer not found." }, { status: 404 });
  return NextResponse.json(answer, { headers: { "Cache-Control": "no-store" } });
}
