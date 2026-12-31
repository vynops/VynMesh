import type { Db } from "./sql/types.ts";
import { columnNames } from "./sql/dialect.ts";
import { requestAiWithUsage } from "./ai-usage.ts";

export type EmbeddingRuntime = { provider: string; endpoint: string; apiKey: string; model: string };
export type Embedder = (texts: string[]) => Promise<Float32Array[]>;

const BATCH_SIZE = 64;
const EMBED_TIMEOUT_MS = 60_000;

/** Derives an OpenAI-compatible /embeddings URL from the configured chat endpoint. Anthropic has no embeddings API. */
export function embeddingEndpoint(provider: string, chatEndpoint: string) {
  if (provider === "anthropic" || !chatEndpoint) return "";
  const trimmed = chatEndpoint.replace(/\/+$/, "");
  if (/\/chat\/completions$/.test(trimmed)) return trimmed.replace(/\/chat\/completions$/, "/embeddings");
  if (/\/embeddings$/.test(trimmed)) return trimmed;
  return `${trimmed}/embeddings`;
}

export function embeddingsEnabled(runtime: EmbeddingRuntime | undefined): runtime is EmbeddingRuntime {
  return Boolean(runtime && runtime.model && runtime.endpoint && runtime.apiKey);
}

export function providerEmbedder(db: Db, workspaceId: string, runtime: EmbeddingRuntime): Embedder {
  return async (texts) => {
    const { response, payload } = await requestAiWithUsage(db, {
      workspaceId, provider: runtime.provider, model: runtime.model, endpoint: runtime.endpoint,
      init: { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${runtime.apiKey}` }, body: JSON.stringify({ model: runtime.model, input: texts }), signal: AbortSignal.timeout(EMBED_TIMEOUT_MS) },
    });
    if (!response.ok) throw new Error(response.status === 404 ? "The AI provider has no embeddings endpoint for this model (HTTP 404). Choose another embedding model or leave it empty for keyword search." : `Embedding request returned HTTP ${response.status}.`);
    const data = (payload as { data?: Array<{ index?: number; embedding?: number[] }> } | null)?.data;
    if (!data || data.length !== texts.length) throw new Error("Embedding provider returned an unexpected response.");
    return [...data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0)).map((item) => normalize(Float32Array.from(item.embedding ?? [])));
  };
}

export function normalize(vector: Float32Array) {
  let norm = 0;
  for (const value of vector) norm += value * value;
  norm = Math.sqrt(norm);
  if (norm === 0) return vector;
  for (let index = 0; index < vector.length; index++) vector[index] /= norm;
  return vector;
}

export function encodeVector(vector: Float32Array) { return Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength); }
export function decodeVector(blob: Buffer) { return new Float32Array(blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength)); }
/** pgvector text literal, e.g. "[0.1,0.2]". */
export function toPgVector(vector: Float32Array) { return `[${Array.from(vector).join(",")}]`; }

const vectorColumn = new WeakMap<Db, Promise<boolean>>();
/** True when the database stores chunk vectors natively (PostgreSQL with pgvector, migration 5). */
export function hasVectorColumn(db: Db) {
  if (db.dialect !== "postgres") return Promise.resolve(false);
  let known = vectorColumn.get(db);
  if (!known) { known = columnNames(db, "record_chunks").then((columns) => columns.includes("embedding_vec")); vectorColumn.set(db, known); }
  return known;
}

export function dot(a: Float32Array, b: Float32Array) { if (a.length !== b.length) return 0; let sum = 0; for (let index = 0; index < a.length; index++) sum += a[index] * b[index]; return sum; }

/** Embeds chunks that are missing a vector for the current model. Returns how many remain so the caller can re-queue. */
export async function embedPendingChunks(db: Db, workspaceId: string, model: string, embed: Embedder, maxChunks = 2000) {
  const pending = await db.all<{ id: string; text: string; title: string }>(`select c.id, c.text, r.title from record_chunks c join catalog_records r on r.id = c.record_id
    where c.workspace_id = ? and r.removed_at is null and (c.embedding is null or c.embedding_model is distinct from ?) order by c.created_at limit ?`, [workspaceId, model, maxChunks]);
  const native = await hasVectorColumn(db);
  const update = native
    ? "update record_chunks set embedding = ?, embedding_model = ?, embedding_vec = ?::vector where id = ?"
    : "update record_chunks set embedding = ?, embedding_model = ? where id = ?";
  let embedded = 0;
  for (let offset = 0; offset < pending.length; offset += BATCH_SIZE) {
    const batch = pending.slice(offset, offset + BATCH_SIZE);
    const vectors = await embed(batch.map((chunk) => `${chunk.title}\n${chunk.text}`));
    await db.transaction(async () => { for (const [index, chunk] of batch.entries()) await db.run(update, native ? [encodeVector(vectors[index]), model, toPgVector(vectors[index]), chunk.id] : [encodeVector(vectors[index]), model, chunk.id]); });
    embedded += batch.length;
  }
  const remaining = (await db.get<{ count: number }>(`select count(*) as count from record_chunks c join catalog_records r on r.id = c.record_id where c.workspace_id = ? and r.removed_at is null and (c.embedding is null or c.embedding_model is distinct from ?)`, [workspaceId, model]))!.count;
  return { embedded, remaining };
}
