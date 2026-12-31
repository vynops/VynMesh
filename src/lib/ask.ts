import { resolveScope, type ScopeInput } from "@/lib/collections";
import { getDb } from "@/lib/db";
import { createInvestigation } from "@/lib/mesh-store";
import { answerQuestion, type GroundedAnswer } from "@/lib/model";

export type Caller = { workspaceId: string; userId: string; role: string; email?: string };

export class AskError extends Error {}

/** One governed question → answer → saved investigation, shared by the UI, REST API and MCP server. */
export async function askAndRecord(caller: Caller, rawQuestion: unknown, scope: ScopeInput = {}): Promise<GroundedAnswer & { investigationId: string }> {
  const question = typeof rawQuestion === "string" ? rawQuestion.trim() : "";
  if (!question) throw new AskError("A question is required.");
  if (question.length > 2000) throw new AskError("Questions are limited to 2000 characters.");
  const filters = await resolveScope(await getDb(), caller.workspaceId, scope);
  const grounded = await answerQuestion(caller.workspaceId, question, filters, caller.role, caller.email, { userId: caller.userId });
  const investigationId = await createInvestigation(caller.workspaceId, caller.userId, question, grounded.evidence, grounded.answer, grounded.model, grounded.confidence, { declined: grounded.declined, retrieval: grounded.retrieval, warnings: grounded.warnings, sql: grounded.sql, confidenceDetail: grounded.confidenceDetail, traceIds: grounded.traceIds });
  return { ...grounded, investigationId };
}
