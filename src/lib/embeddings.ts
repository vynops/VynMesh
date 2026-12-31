import type Database from "better-sqlite3";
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

export function providerEmbedder(db: Database.Database, workspaceId: string, runtime: EmbeddingRuntime): Embedder {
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
export function dot(a: Float32Array, b: Float32Array) { if (a.length !== b.length) return 0; let sum = 0; for (let index = 0; index < a.length; index++) sum += a[index] * b[index]; return sum; }

/** Embeds chunks that are missing a vector for the current model. Returns how many remain so the caller can re-queue. */
export async function embedPendingChunks(db: Database.Database, workspaceId: string, model: string, embed: Embedder, maxChunks = 2000) {
  const pending = db.prepare(`select c.id, c.text, r.title from record_chunks c join catalog_records r on r.id = c.record_id
    where c.workspace_id = ? and r.removed_at is null and (c.embedding is null or c.embedding_model is not ?) order by c.created_at limit ?`).all(workspaceId, model, maxChunks) as Array<{ id: string; text: string; title: string }>;
  const update = db.prepare("update record_chunks set embedding = ?, embedding_model = ? where id = ?");
  let embedded = 0;
  for (let offset = 0; offset < pending.length; offset += BATCH_SIZE) {
    const batch = pending.slice(offset, offset + BATCH_SIZE);
    const vectors = await embed(batch.map((chunk) => `${chunk.title}\n${chunk.text}`));
    db.transaction(() => { batch.forEach((chunk, index) => update.run(encodeVector(vectors[index]), model, chunk.id)); })();
    embedded += batch.length;
  }
  const remaining = (db.prepare(`select count(*) as count from record_chunks c join catalog_records r on r.id = c.record_id where c.workspace_id = ? and r.removed_at is null and (c.embedding is null or c.embedding_model is not ?)`).get(workspaceId, model) as { count: number }).count;
  return { embedded, remaining };
}
