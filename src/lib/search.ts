import { resolveScope, type ScopeInput } from "@/lib/collections";
import { getDb } from "@/lib/db";
import { providerEmbedder } from "@/lib/embeddings";
import { accessibleSourceIds, recordPrincipals, restrictSourceFilter } from "@/lib/governance";
import { hybridSearch } from "@/lib/retrieval";
import { getEmbeddingRuntime } from "@/lib/settings-store";

export type SearchHit = { recordId: string; sourceId: string; sourceName: string; title: string; domain: string; location: string; excerpt: string; score: number; updatedAt?: string };
export type SearchResult = { query: string; results: SearchHit[]; retrieval: "hybrid" | "keyword"; warnings: string[] };

/** Governed keyword + semantic search with no AI answer: same source, record-ACL and masking rules as Ask. */
export async function searchRecords(caller: { workspaceId: string; role: string; email?: string }, rawQuery: unknown, scope: ScopeInput = {}, rawLimit: unknown = 20): Promise<SearchResult> {
  const query = typeof rawQuery === "string" ? rawQuery.trim().slice(0, 500) : "";
  if (!query) return { query, results: [], retrieval: "keyword", warnings: [] };
  const db = await getDb();
  const limit = Math.min(Math.max(Math.round(Number(rawLimit) || 20), 1), 50);
  const filters = await resolveScope(db, caller.workspaceId, scope);
  const sourceIds = restrictSourceFilter(filters.sourceIds, await accessibleSourceIds(db, caller.workspaceId, caller.role));
  if (sourceIds.length === 0) return { query, results: [], retrieval: "keyword", warnings: [] };
  const warnings: string[] = [];
  const embedding = await getEmbeddingRuntime(caller.workspaceId);
  let queryVector: Float32Array | undefined;
  if (embedding) {
    try { [queryVector] = await providerEmbedder(db, caller.workspaceId, embedding)([query]); }
    catch (error) { warnings.push(`Semantic search unavailable, used keyword search: ${error instanceof Error ? error.message : "embedding failed"}`); }
  }
  const chunks = await hybridSearch(db, { workspaceId: caller.workspaceId, question: query, queryVector, embeddingModel: embedding?.model, limit, perRecord: 1, filters: { ...filters, sourceIds, principals: recordPrincipals(caller.role, caller.email) } });
  return {
    query, warnings, retrieval: queryVector ? "hybrid" : "keyword",
    results: chunks.map((chunk) => ({ recordId: chunk.recordId, sourceId: chunk.sourceId, sourceName: chunk.sourceName, title: chunk.title, domain: chunk.domain, location: chunk.location, excerpt: chunk.text.length > 400 ? `${chunk.text.slice(0, 400)}…` : chunk.text, score: chunk.relevance, updatedAt: chunk.updatedAt })),
  };
}
