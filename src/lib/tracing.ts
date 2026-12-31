import type Database from "better-sqlite3";

/** Bump when a prompt template changes so every answer can be tied to the exact prompt wording used. */
export const PROMPT_VERSIONS = { answer: "grounded-answer-v3", sql: "text-to-sql-v2" } as const;

export type TracePurpose = keyof typeof PROMPT_VERSIONS;
export type TraceInput = { workspaceId: string; userId?: string; purpose: TracePurpose; provider: string; model: string; evidenceIds: string[]; masking: Record<string, unknown>; status: "ok" | "error"; latencyMs: number; error?: string };
export type AiTrace = { id: number; purpose: string; provider: string; model: string; promptVersion: string; evidenceIds: string[]; masking: Record<string, unknown>; status: string; latencyMs: number | null; error: string | null; createdAt: string };

export function recordTrace(db: Database.Database, input: TraceInput) {
  return Number(db.prepare("insert into ai_traces (workspace_id, user_id, purpose, provider, model, prompt_version, evidence_ids, masking, status, latency_ms, error) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .run(input.workspaceId, input.userId ?? null, input.purpose, input.provider, input.model, PROMPT_VERSIONS[input.purpose], JSON.stringify(input.evidenceIds), JSON.stringify(input.masking), input.status, Math.round(input.latencyMs), input.error?.slice(0, 500) ?? null).lastInsertRowid);
}

export function linkTraces(db: Database.Database, workspaceId: string, traceIds: number[], investigationId: string) {
  const statement = db.prepare("update ai_traces set investigation_id = ? where id = ? and workspace_id = ?");
  for (const id of traceIds) statement.run(investigationId, id, workspaceId);
}

export function tracesForInvestigation(db: Database.Database, workspaceId: string, investigationId: string): AiTrace[] {
  const rows = db.prepare("select id, purpose, provider, model, prompt_version, evidence_ids, masking, status, latency_ms, error, created_at from ai_traces where workspace_id = ? and investigation_id = ? order by id")
    .all(workspaceId, investigationId) as Array<{ id: number; purpose: string; provider: string; model: string; prompt_version: string; evidence_ids: string; masking: string; status: string; latency_ms: number | null; error: string | null; created_at: string }>;
  return rows.map((row) => ({ id: row.id, purpose: row.purpose, provider: row.provider, model: row.model, promptVersion: row.prompt_version, evidenceIds: parseJson(row.evidence_ids, []), masking: parseJson(row.masking, {}), status: row.status, latencyMs: row.latency_ms, error: row.error, createdAt: row.created_at }));
}

function parseJson<T>(value: string, fallback: T): T { try { return JSON.parse(value) as T; } catch { return fallback; } }
