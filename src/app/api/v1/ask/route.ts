import { NextResponse } from "next/server";
import { authenticateApi } from "@/lib/api-auth";
import { AskError, askAndRecord } from "@/lib/ask";
import { canWrite } from "@/lib/auth";

export const runtime = "nodejs";

export async function POST(request: Request) {
  const { caller, error } = await authenticateApi(request, { limit: 30 });
  if (error) return error;
  if (!canWrite(caller.role)) return NextResponse.json({ error: "Asking questions requires the analyst role or higher." }, { status: 403 });
  const body = await request.json().catch(() => ({})) as Record<string, unknown>;
  try {
    const answer = await askAndRecord(caller, body.question, body);
    return NextResponse.json({ id: answer.investigationId, answer: answer.answer, declined: answer.declined, confidence: answer.confidenceDetail, model: answer.model, retrieval: answer.retrieval, warnings: answer.warnings, evidence: answer.evidence, sql: answer.sql ?? [] });
  } catch (askError) {
    if (askError instanceof AskError) return NextResponse.json({ error: askError.message }, { status: 400 });
    throw askError;
  }
}
