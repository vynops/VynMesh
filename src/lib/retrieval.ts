import type { Db } from "./sql/types.ts";
import { decodeVector, dot, hasVectorColumn, toPgVector } from "./embeddings.ts";
import { recordAclClause } from "./governance.ts";

export type RetrievalFilters = { sourceIds?: string[]; domains?: string[]; /** UTC "YYYY-MM-DD HH:MM:SS" lower bound on when the record last changed. */ updatedAfter?: string; /** Record-ACL principals the caller matches; undefined skips record ACLs. */ principals?: string[] };
export type RetrievedChunk = { chunkId: string; recordId: string; sourceId: string; sourceName: string; title: string; domain: "structured" | "semi-structured" | "unstructured"; location: string; text: string; score: number; relevance: number; coverage: number; cosine?: number; updatedAt?: string };
export type RetrievalOptions = { workspaceId: string; question: string; queryVector?: Float32Array; embeddingModel?: string; limit?: number; perRecord?: number; filters?: RetrievalFilters };

const RRF_K = 60;
const CANDIDATES = 50;
/** Vector-only matches below this cosine similarity are treated as noise. */
const MIN_COSINE = Number(process.env.VYNMESH_MIN_COSINE ?? 0.3);
const STOPWORDS = new Set("a an and are as at be by can could did do does for from had has have how i in is it its me my of on or our show tell that the their them there these this to was we were what when where which who why will with you your about give list find please any all".split(" "));

export function queryTerms(question: string) {
  return [...new Set((question.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? []).filter((term) => !STOPWORDS.has(term)))];
}

/** Hybrid retrieval: BM25 over chunks + cosine over stored embeddings, fused with reciprocal rank fusion, then a lexical-coverage rerank. */
export async function hybridSearch(db: Db, options: RetrievalOptions): Promise<RetrievedChunk[]> {
  const terms = queryTerms(options.question);
  const limit = options.limit ?? 6;
  const perRecord = options.perRecord ?? 2;
  const { clause, params } = filterClause(db, options);
  type Row = { id: string; record_id: string; source_id: string; source_name: string; title: string; domain: RetrievedChunk["domain"]; location: string; text: string; updated_at: string };
  const candidates = new Map<string, Row & { rrf: number; cosine?: number }>();
  const add = (row: Row, rank: number, cosine?: number) => {
    const current = candidates.get(row.id) ?? { ...row, rrf: 0 };
    current.rrf += 1 / (RRF_K + rank + 1);
    if (cosine !== undefined) current.cosine = cosine;
    candidates.set(row.id, current);
  };
  const columns = "c.id, c.record_id, c.source_id, r.source_name, r.title, r.domain, c.location, c.text, r.updated_at";

  if (terms.length > 0) {
    const postgres = db.dialect === "postgres";
    const match = postgres ? terms.join(" | ") : terms.map((term) => `"${term.replace(/"/g, "")}"`).join(" OR ");
    const rows = await db.all<Row>(`select ${columns} from chunk_fts f join record_chunks c on c.id = f.id join catalog_records r on r.id = c.record_id
      where ${postgres ? "f.tsv @@ to_tsquery('english', ?)" : "chunk_fts match ?"} and c.workspace_id = ? and r.removed_at is null ${clause}
      order by ${postgres ? "ts_rank(f.tsv, to_tsquery('english', ?)) desc" : "bm25(chunk_fts)"} limit ${CANDIDATES}`, postgres ? [match, options.workspaceId, ...params, match] : [match, options.workspaceId, ...params]);
    rows.forEach((row, rank) => add(row, rank));
  }

  if (options.queryVector && options.embeddingModel && await hasVectorColumn(db)) {
    const vector = toPgVector(options.queryVector);
    const rows = await db.all<Row & { cosine: number }>(`select ${columns}, 1 - (c.embedding_vec <=> ?::vector) as cosine from record_chunks c join catalog_records r on r.id = c.record_id
      where c.workspace_id = ? and r.removed_at is null and c.embedding_vec is not null and c.embedding_model = ? ${clause}
      order by c.embedding_vec <=> ?::vector limit ${CANDIDATES}`, [vector, options.workspaceId, options.embeddingModel, ...params, vector]);
    rows.forEach(({ cosine, ...row }, rank) => add(row, rank, cosine));
  } else if (options.queryVector && options.embeddingModel) {
    const rows = await db.all<Row & { embedding: Buffer }>(`select ${columns}, c.embedding from record_chunks c join catalog_records r on r.id = c.record_id
      where c.workspace_id = ? and r.removed_at is null and c.embedding is not null and c.embedding_model = ? ${clause}`, [options.workspaceId, options.embeddingModel, ...params]);
    rows.map(({ embedding, ...row }) => ({ row, cosine: dot(options.queryVector!, decodeVector(embedding)) }))
      .sort((a, b) => b.cosine - a.cosine).slice(0, CANDIDATES)
      .forEach(({ row, cosine }, rank) => add(row, rank, cosine));
  }

  if (candidates.size === 0) return [];
  const maxRrf = Math.max(...[...candidates.values()].map((item) => item.rrf));
  const scored = [...candidates.values()].map((item) => {
    const coverage = termCoverage(terms, `${item.title} ${item.text}`);
    const score = 0.7 * (item.rrf / maxRrf) + 0.3 * coverage;
    const semantic = item.cosine === undefined ? coverage : Math.max(0, item.cosine);
    return { ...item, coverage, score, relevance: Math.round(100 * Math.min(1, 0.5 * coverage + 0.5 * semantic)) };
  }).filter((item) => item.coverage > 0 || (item.cosine ?? 0) >= MIN_COSINE).sort((a, b) => b.score - a.score);

  const perRecordCount = new Map<string, number>();
  const results: RetrievedChunk[] = [];
  for (const item of scored) {
    const count = perRecordCount.get(item.record_id) ?? 0;
    if (count >= perRecord) continue;
    perRecordCount.set(item.record_id, count + 1);
    results.push({ chunkId: item.id, recordId: item.record_id, sourceId: item.source_id, sourceName: item.source_name, title: item.title, domain: item.domain, location: item.location, text: item.text, score: Number(item.score.toFixed(4)), relevance: item.relevance, coverage: Number(item.coverage.toFixed(3)), cosine: item.cosine === undefined ? undefined : Number(item.cosine.toFixed(4)), updatedAt: item.updated_at });
    if (results.length >= limit) break;
  }
  return results;
}

/** Fraction of query terms present in the text; 5-char prefixes tolerate plural/tense variants. */
export function termCoverage(terms: string[], text: string) {
  if (terms.length === 0) return 0;
  const haystack = text.toLowerCase();
  return terms.filter((term) => haystack.includes(term.length > 5 ? term.slice(0, 5) : term)).length / terms.length;
}

function filterClause(db: Db, options: RetrievalOptions) {
  const parts: string[] = [];
  const params: string[] = [];
  if (options.filters?.sourceIds?.length) { parts.push(`c.source_id in (${options.filters.sourceIds.map(() => "?").join(",")})`); params.push(...options.filters.sourceIds); }
  if (options.filters?.domains?.length) { parts.push(`r.domain in (${options.filters.domains.map(() => "?").join(",")})`); params.push(...options.filters.domains); }
  if (options.filters?.updatedAfter) { parts.push("r.updated_at >= ?"); params.push(options.filters.updatedAfter); }
  const acl = recordAclClause(db, options.filters?.principals);
  if (acl.clause) { parts.push(acl.clause.replace(/^and /, "")); params.push(...acl.params); }
  return { clause: parts.length ? `and ${parts.join(" and ")}` : "", params };
}
