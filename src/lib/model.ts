import type { Evidence } from "@/lib/mesh-store";
import { requestAiWithUsage } from "@/lib/ai-usage";
import { DECLINE_MESSAGE, NOT_ENOUGH_EVIDENCE, assessEvidence, buildGroundedPrompt, detectConflicts, explainConfidence, extractiveAnswer, validateCitations, type ConfidenceExplanation } from "@/lib/answering";
import { sourcesRoot } from "@/lib/connectors";
import { getDb } from "@/lib/db";
import { providerEmbedder } from "@/lib/embeddings";
import { accessibleSourceIds, parseMaskedColumns, recordPrincipals, restrictSourceFilter } from "@/lib/governance";
import { hybridSearch, type RetrievalFilters, type RetrievedChunk } from "@/lib/retrieval";
import { decryptConfig } from "@/lib/secrets";
import { recordTrace, type TracePurpose } from "@/lib/tracing";
import { getAiRuntimeConfig, getEmbeddingRuntime, type AiRuntimeConfig } from "@/lib/settings-store";
import { buildSqlPrompt, formatSqlEvidence, introspect, isAnalyticalQuestion, runGuardedQuery, sqliteTarget, type SqlTarget } from "@/lib/text-to-sql";

export type GroundedAnswer = { answer: string; model: string; evidence: Evidence[]; confidence: number; confidenceDetail: ConfidenceExplanation; declined: boolean; retrieval: "hybrid" | "keyword"; warnings: string[]; sql?: Array<{ sourceName: string; sql: string; rows: number }>; traceIds: number[] };
export type AnswerOptions = { userId?: string };
type TraceContext = { userId?: string; traceIds: number[] };

const EXTRACTIVE_MODEL = "extractive-grounded-v2";
const MAX_SQL_SOURCES = 2;

/** Retrieve (+ SQL for analytical questions), assess, then answer with validated citations, or decline when evidence is weak. */
export async function answerQuestion(workspaceId: string, question: string, filters?: RetrievalFilters, role = "owner", email?: string, options: AnswerOptions = {}): Promise<GroundedAnswer> {
  const db = await getDb();
  const warnings: string[] = [];
  const trace: TraceContext = { userId: options.userId, traceIds: [] };
  const allowed = await accessibleSourceIds(db, workspaceId, role);
  const scoped: RetrievalFilters = { ...filters, sourceIds: restrictSourceFilter(filters?.sourceIds, allowed), principals: recordPrincipals(role, email) };
  const empty = (strength = 0) => explainConfidence({ strength, citedCount: 0, evidenceCount: 0, declined: true, modelUsed: false });
  if (scoped.sourceIds?.length === 0) {
    const hasSources = Boolean(await db.get("select 1 from sources where workspace_id = ? and deleted_at is null limit 1", [workspaceId]));
    return { answer: DECLINE_MESSAGE, model: EXTRACTIVE_MODEL, evidence: [], confidence: 0, confidenceDetail: { ...empty(), score: 0 }, declined: true, retrieval: "keyword", warnings: filters?.sourceIds?.length ? ["No sources you can access match the selected filters."] : hasSources ? ["You don't have access to the sources that could answer this."] : [], traceIds: [] };
  }
  const policies = await sourcePolicies(workspaceId);
  const embedding = await getEmbeddingRuntime(workspaceId);
  let queryVector: Float32Array | undefined;
  if (embedding) {
    try { [queryVector] = await providerEmbedder(db, workspaceId, embedding)([question]); }
    catch (error) { warnings.push(`Semantic search unavailable, used keyword search: ${error instanceof Error ? error.message : "embedding failed"}`); }
  }
  const retrieved = await hybridSearch(db, { workspaceId, question, queryVector, embeddingModel: embedding?.model, limit: 6, perRecord: 1, filters: scoped });
  const runtime = await getAiRuntimeConfig(workspaceId);
  const modelReady = Boolean(runtime.endpoint && runtime.apiKey);
  const sqlRuns: NonNullable<GroundedAnswer["sql"]> = [];
  const sqlChunks: RetrievedChunk[] = [];
  if (modelReady && isAnalyticalQuestion(question)) {
    const sqlAllowed = (scoped.sourceIds ?? allowed).filter((id) => policies.get(id)?.aiPolicy !== "extractive-only");
    for (const target of await sqlTargets(workspaceId, sqlAllowed, retrieved)) {
      try {
        const result = await sqlForSource(workspaceId, question, target, runtime, trace);
        if (!result) continue;
        sqlRuns.push({ sourceName: target.sourceName, sql: result.sql, rows: result.rows.length });
        sqlChunks.push({ chunkId: `sql-${target.sourceId}`, recordId: `sql:${target.sourceId}`, sourceId: target.sourceId, sourceName: target.sourceName, title: "SQL query", domain: "structured", location: "SQL query", text: formatSqlEvidence(result), score: 1, relevance: 95, coverage: 1, updatedAt: new Date().toISOString() });
      } catch (error) {
        warnings.push(`Could not run a query on ${target.sourceName}: ${error instanceof Error ? error.message : "query failed"}`);
      }
    }
  }
  const chunks = [...sqlChunks, ...retrieved].slice(0, 8);
  const conflicts = detectConflicts(chunks);
  warnings.push(...conflicts);
  const evidence = toEvidence(chunks);
  const retrieval = queryVector ? "hybrid" as const : "keyword" as const;
  const textAssessment = assessEvidence(question, retrieved);
  const assessment = sqlChunks.length > 0 ? { sufficient: true, strength: Math.max(0.8, textAssessment.strength) } : textAssessment;
  const base = { evidence, retrieval, warnings, traceIds: trace.traceIds, ...(sqlRuns.length ? { sql: sqlRuns } : {}) };
  const now = Date.now();
  const evidenceAgesDays = chunks.map((chunk) => chunk.updatedAt ? (now - Date.parse(/[zZ]$/.test(chunk.updatedAt) ? chunk.updatedAt : `${chunk.updatedAt.replace(" ", "T")}Z`)) / 86_400_000 : Number.NaN);
  const finish = (answer: string, model: string, declined: boolean, citedCount: number, modelUsed: boolean, invalidCitations = 0): GroundedAnswer => {
    const confidenceDetail = explainConfidence({ strength: assessment.strength, citedCount, evidenceCount: chunks.length, declined, modelUsed, invalidCitations, conflicts: conflicts.length, evidenceAgesDays });
    return { ...base, answer, model, declined, confidence: confidenceDetail.score, confidenceDetail };
  };
  if (!assessment.sufficient) return finish(DECLINE_MESSAGE, EXTRACTIVE_MODEL, true, 0, false);

  const restricted = [...new Set(chunks.filter((chunk) => policies.get(chunk.sourceId)?.aiPolicy === "extractive-only").map((chunk) => chunk.sourceName))];
  if (modelReady && restricted.length > 0) warnings.push(`Policy keeps ${restricted.join(", ")} away from AI models, so this answer quotes the evidence directly.`);
  if (modelReady && restricted.length === 0) {
    try {
      const masking = { maskedColumns: Object.fromEntries([...new Set(chunks.map((chunk) => chunk.sourceId))].map((id) => [id, policies.get(id)?.maskedColumns ?? []]).filter(([, columns]) => (columns as string[]).length > 0)), piiRedacted: true };
      const generated = await generateWithModel(workspaceId, question, chunks, runtime, trace, masking);
      if (generated.removedSentences > 0) warnings.push(`Ignored ${generated.removedSentences} instruction-like sentence(s) found inside source data.`);
      if (generated.text.trim() === NOT_ENOUGH_EVIDENCE || generated.text.includes(NOT_ENOUGH_EVIDENCE)) return finish(DECLINE_MESSAGE, runtime.model, true, 0, true);
      const checked = validateCitations(generated.text, chunks.length);
      if (checked.invalid > 0) warnings.push(`Removed ${checked.invalid} citation(s) that did not match any evidence.`);
      if (checked.cited.length === 0) warnings.push("The model answer did not cite evidence; verify against the sources below.");
      return finish(checked.answer, runtime.model, false, checked.cited.length, true, checked.invalid);
    } catch (error) {
      warnings.push(`AI model unavailable, showing matching excerpts instead: ${error instanceof Error ? error.message : "request failed"}`);
    }
  }

  const answer = extractiveAnswer(question, chunks);
  const declined = answer === DECLINE_MESSAGE;
  return finish(answer, EXTRACTIVE_MODEL, declined, validateCitations(answer, chunks.length).cited.length, false);
}

async function sourcePolicies(workspaceId: string) {
  const rows = await (await getDb()).all<{ id: string; ai_policy: string | null; masked_columns: string | null }>("select id, ai_policy, masked_columns from sources where workspace_id = ?", [workspaceId]);
  return new Map(rows.map((row) => [row.id, { aiPolicy: row.ai_policy ?? "allow", maskedColumns: parseMaskedColumns(row.masked_columns) }]));
}

type SourceForSql = { id: string; name: string; kind: string; locator: string; secret_config: string | null; masked_columns: string | null; description: string | null };

/** SQL-capable sources the caller may read, preferring ones that already matched the question. */
async function sqlTargets(workspaceId: string, allowedIds: string[], retrieved: RetrievedChunk[]): Promise<SqlTarget[]> {
  if (allowedIds.length === 0) return [];
  const rows = await (await getDb()).all<SourceForSql>(`select id, name, kind, locator, secret_config, masked_columns, description from sources where workspace_id = ? and deleted_at is null and status = 'connected' and kind in ('sqlite','postgres','snowflake') and id in (${allowedIds.map(() => "?").join(",")})`, [workspaceId, ...allowedIds]);
  const hits = new Map<string, number>();
  retrieved.forEach((chunk, index) => hits.set(chunk.sourceId, (hits.get(chunk.sourceId) ?? 0) + (retrieved.length - index)));
  return rows.sort((a, b) => (hits.get(b.id) ?? 0) - (hits.get(a.id) ?? 0)).slice(0, MAX_SQL_SOURCES).flatMap((row): SqlTarget[] => {
    const maskedColumns = parseMaskedColumns(row.masked_columns);
    const description = row.description ?? "";
    if (row.kind === "sqlite") return [{ kind: "sqlite", sourceId: row.id, sourceName: row.name, description, maskedColumns, ...sqliteTarget(sourcesRoot, row.locator) }];
    const config = row.secret_config ? decryptConfig(row.secret_config) : {};
    if (row.kind === "snowflake") return config.account && config.username && config.password && config.query ? [{ kind: "snowflake", sourceId: row.id, sourceName: row.name, description, maskedColumns, query: config.query, config: { account: config.account, username: config.username, password: config.password, warehouse: config.warehouse, database: config.database, schema: config.schema, role: config.role } }] : [];
    return config.connectionString && config.query ? [{ kind: "postgres", sourceId: row.id, sourceName: row.name, description, maskedColumns, connectionString: config.connectionString, query: config.query }] : [];
  });
}

async function sqlForSource(workspaceId: string, question: string, target: SqlTarget, runtime: AiRuntimeConfig, trace: TraceContext) {
  const schema = await introspect(target);
  if (schema.columns.length === 0) return null;
  const prompt = buildSqlPrompt(question, target.sourceName, schema, target.kind, target.description);
  const generated = (await callModel(workspaceId, runtime, prompt.system, prompt.user, 600, { ...trace, purpose: "sql", evidenceIds: [`source:${target.sourceId}`], masking: { maskedColumns: target.maskedColumns } })).trim();
  if (/^NONE\b/i.test(generated)) return null;
  return runGuardedQuery(target, generated);
}

async function generateWithModel(workspaceId: string, question: string, chunks: RetrievedChunk[], runtime: AiRuntimeConfig, trace: TraceContext, masking: Record<string, unknown>) {
  const prompt = buildGroundedPrompt(question, chunks);
  return { text: await callModel(workspaceId, runtime, prompt.system, prompt.user, 2048, { ...trace, purpose: "answer", evidenceIds: chunks.map((chunk) => chunk.recordId), masking: { ...masking, removedSentences: prompt.removedSentences } }), removedSentences: prompt.removedSentences };
}

async function callModel(workspaceId: string, runtime: AiRuntimeConfig, system: string, user: string, maxTokens: number, trace: TraceContext & { purpose: TracePurpose; evidenceIds: string[]; masking: Record<string, unknown> }) {
  const started = Date.now();
  const record = async (status: "ok" | "error", error?: string) => trace.traceIds.push(await recordTrace(await getDb(), { workspaceId, userId: trace.userId, purpose: trace.purpose, provider: runtime.provider, model: runtime.model, evidenceIds: trace.evidenceIds, masking: trace.masking, status, latencyMs: Date.now() - started, error }));
  try {
    const text = await callModelOnce(workspaceId, runtime, system, user, maxTokens);
    await record("ok");
    return text;
  } catch (error) {
    await record("error", error instanceof Error ? error.message : String(error));
    throw error;
  }
}

async function callModelOnce(workspaceId: string, runtime: AiRuntimeConfig, system: string, user: string, maxTokens: number) {
  const anthropic = runtime.provider === "anthropic";
  const headers: Record<string, string> = anthropic
    ? { "Content-Type": "application/json", "x-api-key": runtime.apiKey, "anthropic-version": "2023-06-01" }
    : { "Content-Type": "application/json", Authorization: `Bearer ${runtime.apiKey}` };
  const requestBody = anthropic
    ? { model: runtime.model, max_tokens: maxTokens, system, messages: [{ role: "user", content: user }] }
    : { model: runtime.model, temperature: 0, messages: [{ role: "system", content: system }, { role: "user", content: user }] };
  const { response, payload: responsePayload } = await requestAiWithUsage(await getDb(), {
    workspaceId, provider: runtime.provider, model: runtime.model, endpoint: runtime.endpoint,
    init: { method: "POST", headers, body: JSON.stringify(requestBody), signal: AbortSignal.timeout(90_000) },
  });
  if (!response.ok) throw new Error(`Model provider returned ${response.status}.`);
  const payload = responsePayload as { choices?: Array<{ message?: { content?: string } }>; content?: Array<{ type?: string; text?: string }> } | null;
  const text = anthropic ? payload?.content?.find((item) => item.type === "text")?.text?.trim() : payload?.choices?.[0]?.message?.content?.trim();
  if (!text) throw new Error("Model provider returned an empty answer.");
  return text;
}

function toEvidence(chunks: RetrievedChunk[]): Evidence[] {
  return chunks.map((chunk, index) => ({ id: chunk.recordId, sourceId: chunk.sourceId, sourceName: chunk.sourceName, title: chunk.location, domain: chunk.domain, excerpt: chunk.text.length > 700 ? `${chunk.text.slice(0, 699)}…` : chunk.text, relevance: chunk.relevance, citation: `[${index + 1}] ${chunk.sourceName}:${chunk.location}` }));
}
