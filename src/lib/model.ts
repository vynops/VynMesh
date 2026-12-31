import type { Evidence } from "@/lib/mesh-store";
import { requestAiWithUsage } from "@/lib/ai-usage";
import { DECLINE_MESSAGE, NOT_ENOUGH_EVIDENCE, assessEvidence, buildGroundedPrompt, computeConfidence, detectConflicts, extractiveAnswer, validateCitations } from "@/lib/answering";
import { sourcesRoot } from "@/lib/connectors";
import { getDb } from "@/lib/db";
import { providerEmbedder } from "@/lib/embeddings";
import { accessibleSourceIds, parseMaskedColumns, recordPrincipals, restrictSourceFilter } from "@/lib/governance";
import { hybridSearch, type RetrievalFilters, type RetrievedChunk } from "@/lib/retrieval";
import { decryptConfig } from "@/lib/secrets";
import { getAiRuntimeConfig, getEmbeddingRuntime } from "@/lib/settings-store";
import { buildSqlPrompt, formatSqlEvidence, introspect, isAnalyticalQuestion, runGuardedQuery, sqliteTarget, type SqlTarget } from "@/lib/text-to-sql";

export type GroundedAnswer = { answer: string; model: string; evidence: Evidence[]; confidence: number; declined: boolean; retrieval: "hybrid" | "keyword"; warnings: string[]; sql?: Array<{ sourceName: string; sql: string; rows: number }> };

const EXTRACTIVE_MODEL = "extractive-grounded-v2";
const MAX_SQL_SOURCES = 2;

/** Retrieve (+ SQL for analytical questions) → assess → answer with validated citations, or decline when evidence is weak. */
export async function answerQuestion(workspaceId: string, question: string, filters?: RetrievalFilters, role = "owner", email?: string): Promise<GroundedAnswer> {
  const db = getDb();
  const warnings: string[] = [];
  const allowed = accessibleSourceIds(db, workspaceId, role);
  const scoped: RetrievalFilters = { ...filters, sourceIds: restrictSourceFilter(filters?.sourceIds, allowed), principals: recordPrincipals(role, email) };
  if (scoped.sourceIds?.length === 0) {
    const hasSources = Boolean(db.prepare("select 1 from sources where workspace_id = ? and deleted_at is null limit 1").get(workspaceId));
    return { answer: DECLINE_MESSAGE, model: EXTRACTIVE_MODEL, evidence: [], confidence: 0, declined: true, retrieval: "keyword", warnings: hasSources ? ["You don't have access to the sources that could answer this."] : [] };
  }
  const embedding = getEmbeddingRuntime(workspaceId);
  let queryVector: Float32Array | undefined;
  if (embedding) {
    try { [queryVector] = await providerEmbedder(db, workspaceId, embedding)([question]); }
    catch (error) { warnings.push(`Semantic search unavailable, used keyword search: ${error instanceof Error ? error.message : "embedding failed"}`); }
  }
  const retrieved = hybridSearch(db, { workspaceId, question, queryVector, embeddingModel: embedding?.model, limit: 6, perRecord: 1, filters: scoped });
  const runtime = getAiRuntimeConfig(workspaceId);
  const modelReady = Boolean(runtime.endpoint && runtime.apiKey);
  const sqlRuns: NonNullable<GroundedAnswer["sql"]> = [];
  const sqlChunks: RetrievedChunk[] = [];
  if (modelReady && isAnalyticalQuestion(question)) {
    for (const target of sqlTargets(workspaceId, scoped.sourceIds ?? allowed, retrieved)) {
      try {
        const result = await sqlForSource(workspaceId, question, target, runtime);
        if (!result) continue;
        sqlRuns.push({ sourceName: target.sourceName, sql: result.sql, rows: result.rows.length });
        sqlChunks.push({ chunkId: `sql-${target.sourceId}`, recordId: `sql:${target.sourceId}`, sourceId: target.sourceId, sourceName: target.sourceName, title: "SQL query", domain: "structured", location: "SQL query", text: formatSqlEvidence(result), score: 1, relevance: 95, coverage: 1 });
      } catch (error) {
        warnings.push(`Could not run a query on ${target.sourceName}: ${error instanceof Error ? error.message : "query failed"}`);
      }
    }
  }
  const chunks = [...sqlChunks, ...retrieved].slice(0, 8);
  warnings.push(...detectConflicts(chunks));
  const evidence = toEvidence(chunks);
  const retrieval = queryVector ? "hybrid" as const : "keyword" as const;
  const textAssessment = assessEvidence(question, retrieved);
  const assessment = sqlChunks.length > 0 ? { sufficient: true, strength: Math.max(0.8, textAssessment.strength) } : textAssessment;
  const base = { evidence, retrieval, warnings, ...(sqlRuns.length ? { sql: sqlRuns } : {}) };
  if (!assessment.sufficient) return { ...base, answer: DECLINE_MESSAGE, model: EXTRACTIVE_MODEL, confidence: computeConfidence({ strength: assessment.strength, citedCount: 0, evidenceCount: chunks.length, declined: true, modelUsed: false }), declined: true };

  if (modelReady) {
    try {
      const generated = await generateWithModel(workspaceId, question, chunks, runtime);
      if (generated.removedSentences > 0) warnings.push(`Ignored ${generated.removedSentences} instruction-like sentence(s) found inside source data.`);
      if (generated.text.trim() === NOT_ENOUGH_EVIDENCE || generated.text.includes(NOT_ENOUGH_EVIDENCE)) {
        return { ...base, answer: DECLINE_MESSAGE, model: runtime.model, confidence: computeConfidence({ strength: assessment.strength, citedCount: 0, evidenceCount: chunks.length, declined: true, modelUsed: true }), declined: true };
      }
      const checked = validateCitations(generated.text, chunks.length);
      if (checked.invalid > 0) warnings.push(`Removed ${checked.invalid} citation(s) that did not match any evidence.`);
      if (checked.cited.length === 0) warnings.push("The model answer did not cite evidence; verify against the sources below.");
      return { ...base, answer: checked.answer, model: runtime.model, confidence: computeConfidence({ strength: assessment.strength, citedCount: checked.cited.length, evidenceCount: chunks.length, declined: false, modelUsed: true, invalidCitations: checked.invalid }), declined: false };
    } catch (error) {
      warnings.push(`AI model unavailable, showing matching excerpts instead: ${error instanceof Error ? error.message : "request failed"}`);
    }
  }

  const answer = extractiveAnswer(question, chunks);
  const declined = answer === DECLINE_MESSAGE;
  const cited = validateCitations(answer, chunks.length).cited.length;
  return { ...base, answer, model: EXTRACTIVE_MODEL, confidence: computeConfidence({ strength: assessment.strength, citedCount: cited, evidenceCount: chunks.length, declined, modelUsed: false }), declined };
}

type SourceForSql = { id: string; name: string; kind: string; locator: string; secret_config: string | null; masked_columns: string | null; description: string | null };

/** SQL-capable sources the caller may read, preferring ones that already matched the question. */
function sqlTargets(workspaceId: string, allowedIds: string[], retrieved: RetrievedChunk[]): SqlTarget[] {
  if (allowedIds.length === 0) return [];
  const rows = getDb().prepare(`select id, name, kind, locator, secret_config, masked_columns, description from sources where workspace_id = ? and deleted_at is null and status = 'connected' and kind in ('sqlite','postgres','snowflake') and id in (${allowedIds.map(() => "?").join(",")})`).all(workspaceId, ...allowedIds) as SourceForSql[];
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

async function sqlForSource(workspaceId: string, question: string, target: SqlTarget, runtime: ReturnType<typeof getAiRuntimeConfig>) {
  const schema = await introspect(target);
  if (schema.columns.length === 0) return null;
  const prompt = buildSqlPrompt(question, target.sourceName, schema, target.kind, target.description);
  const generated = (await callModel(workspaceId, runtime, prompt.system, prompt.user, 600)).trim();
  if (/^NONE\b/i.test(generated)) return null;
  return runGuardedQuery(target, generated);
}

async function generateWithModel(workspaceId: string, question: string, chunks: RetrievedChunk[], runtime: ReturnType<typeof getAiRuntimeConfig>) {
  const prompt = buildGroundedPrompt(question, chunks);
  return { text: await callModel(workspaceId, runtime, prompt.system, prompt.user, 2048), removedSentences: prompt.removedSentences };
}

async function callModel(workspaceId: string, runtime: ReturnType<typeof getAiRuntimeConfig>, system: string, user: string, maxTokens: number) {
  const anthropic = runtime.provider === "anthropic";
  const headers: Record<string, string> = anthropic
    ? { "Content-Type": "application/json", "x-api-key": runtime.apiKey, "anthropic-version": "2023-06-01" }
    : { "Content-Type": "application/json", Authorization: `Bearer ${runtime.apiKey}` };
  const requestBody = anthropic
    ? { model: runtime.model, max_tokens: maxTokens, system, messages: [{ role: "user", content: user }] }
    : { model: runtime.model, temperature: 0, messages: [{ role: "system", content: system }, { role: "user", content: user }] };
  const { response, payload: responsePayload } = await requestAiWithUsage(getDb(), {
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
