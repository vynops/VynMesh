import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import type { Db } from "./sql/types.ts";
import type { IngestedRecord } from "./connectors.ts";
import { chunkText } from "./chunking.ts";
import { scanAndRedact } from "./pii.ts";

export type ApplyRecordsInput = {
  workspaceId: string; sourceId: string; sourceName: string; records: IngestedRecord[];
  /** True when the read covered the whole source; only then are missing records soft-deleted. */
  complete: boolean;
  rawLocator: string;
  /** Lake key prefix for curated objects, e.g. `curated/<sourceId>`. */
  curatedDir: string; schemaVersion: string;
  /** Stores a curated object and returns its locator (defaults to a local file write). */
  writeCurated?: (key: string, body: string) => string | void;
  /** Encrypted pre-masking originals by source locator, with a plaintext digest so policy or value changes rewrite the record. */
  originals?: Map<string, { encrypted: string; digest: string }>;
};
export type ApplyRecordsResult = { added: number; updated: number; unchanged: number; removed: number; chunksWritten: number };

export function recordId(sourceId: string, locator: string) { return `record-${Buffer.from(`${sourceId}:${locator}`).toString("base64url")}`; }
export function contentHash(record: IngestedRecord, originalDigest?: string) {
  const base = createHash("sha256").update(JSON.stringify([record.title, record.content, record.fields, record.domain])).digest("hex");
  if (!originalDigest && !record.allowedPrincipals) return base;
  return createHash("sha256").update(JSON.stringify([base, originalDigest ?? null, record.allowedPrincipals ?? null])).digest("hex");
}

/** Normalised ACL list (lowercased emails/groups), or null when the record inherits source-level access. */
export function normalizePrincipals(principals: string[] | undefined) {
  if (!principals) return null;
  return [...new Set(principals.map((principal) => principal.trim().toLowerCase()).filter(Boolean))].sort();
}

/** Must be called inside a transaction. Unchanged records are skipped so re-syncs are cheap and keep their embeddings. */
export async function applyRecords(db: Db, input: ApplyRecordsInput): Promise<ApplyRecordsResult> {
  const write = input.writeCurated ?? ((key: string, body: string) => { writeFileSync(key, body); return key; });
  const existing = new Map((await db.all<{ id: string; content_hash: string | null; removed_at: string | null }>("select id, content_hash, removed_at from catalog_records where source_id = ? and workspace_id = ?", [input.sourceId, input.workspaceId])).map((row) => [row.id, row]));
  const upsert = `insert into catalog_records (id, workspace_id, source_id, source_name, domain, title, content, redacted_content, fields, raw_locator, curated_locator, schema_version, entity_keys, lineage, classification, content_hash, masked_original, allowed_principals, removed_at, updated_at)
    values (@id, @workspaceId, @sourceId, @sourceName, @domain, @title, @content, @redactedContent, @fields, @rawLocator, @curatedLocator, @schemaVersion, @entityKeys, @lineage, @classification, @contentHash, @maskedOriginal, @allowedPrincipals, null, datetime('now'))
    on conflict (id) do update set source_name = excluded.source_name, domain = excluded.domain, title = excluded.title, content = excluded.content, redacted_content = excluded.redacted_content, fields = excluded.fields, raw_locator = excluded.raw_locator, curated_locator = excluded.curated_locator, schema_version = excluded.schema_version, entity_keys = excluded.entity_keys, lineage = excluded.lineage, classification = excluded.classification, content_hash = excluded.content_hash, masked_original = excluded.masked_original, allowed_principals = excluded.allowed_principals, removed_at = null, updated_at = datetime('now')`;
  const deleteFts = "delete from catalog_fts where id = ?";
  const insertFts = "insert into catalog_fts (id, title, content, fields) values (?, ?, ?, ?)";
  const result: ApplyRecordsResult = { added: 0, updated: 0, unchanged: 0, removed: 0, chunksWritten: 0 };
  const seen = new Set<string>();

  for (const record of input.records) {
    const id = recordId(input.sourceId, record.sourceLocator);
    if (seen.has(id)) continue;
    seen.add(id);
    const original = input.originals?.get(record.sourceLocator);
    const hash = contentHash(record, original?.digest);
    const previous = existing.get(id);
    if (previous && previous.content_hash === hash && !previous.removed_at) { result.unchanged++; continue; }
    const curatedKey = `${input.curatedDir}/${id}.json`;
    const lineage = JSON.stringify({ sourceId: input.sourceId, sourceName: input.sourceName, sourceLocator: record.sourceLocator, rawLocator: input.rawLocator, ingestedAt: new Date().toISOString() });
    const pii = scanAndRedact(record.content);
    const curatedLocator = write(curatedKey, JSON.stringify({ ...record, id, lineage: JSON.parse(lineage), classification: pii.classification }, null, 2)) || curatedKey;
    const principals = normalizePrincipals(record.allowedPrincipals);
    await db.run(upsert, [{ id, workspaceId: input.workspaceId, sourceId: input.sourceId, sourceName: input.sourceName, domain: record.domain, title: record.title, content: record.content, redactedContent: pii.redacted, fields: JSON.stringify(record.fields), rawLocator: input.rawLocator, curatedLocator, schemaVersion: input.schemaVersion, entityKeys: JSON.stringify(record.entityKeys), lineage, classification: pii.classification, contentHash: hash, maskedOriginal: original?.encrypted ?? null, allowedPrincipals: principals ? JSON.stringify(principals) : null }]);
    await db.run(deleteFts, [id]);
    await db.run(insertFts, [id, record.title, pii.redacted, record.fields.join(" ")]);
    result.chunksWritten += await replaceChunks(db, { workspaceId: input.workspaceId, sourceId: input.sourceId, recordId: id, locator: record.sourceLocator, title: record.title, redacted: pii.redacted });
    if (previous) result.updated++; else result.added++;
  }

  if (input.complete) {
    const markRemoved = "update catalog_records set removed_at = datetime('now') where id = ?";
    for (const [id, row] of existing) {
      if (seen.has(id) || row.removed_at) continue;
      await db.run(markRemoved, [id]);
      await db.run(deleteFts, [id]);
      await deleteChunks(db, id);
      result.removed++;
    }
  }
  return result;
}

export async function replaceChunks(db: Db, input: { workspaceId: string; sourceId: string; recordId: string; locator: string; title: string; redacted: string }) {
  await deleteChunks(db, input.recordId);
  const chunks = chunkText(input.redacted);
  const insert = "insert into record_chunks (id, workspace_id, record_id, source_id, ordinal, location, text) values (?, ?, ?, ?, ?, ?, ?)";
  const insertFts = "insert into chunk_fts (id, record_id, text) values (?, ?, ?)";
  for (const chunk of chunks) {
    const id = `${input.recordId}:${chunk.ordinal}`;
    const location = chunks.length > 1 ? `${input.locator} (part ${chunk.ordinal + 1}/${chunks.length})` : input.locator;
    await db.run(insert, [id, input.workspaceId, input.recordId, input.sourceId, chunk.ordinal, location, chunk.text]);
    await db.run(insertFts, [id, input.recordId, `${input.title}\n${chunk.text}`]);
  }
  return chunks.length;
}

export async function deleteChunks(db: Db, id: string) {
  await db.run("delete from chunk_fts where record_id = ?", [id]);
  await db.run("delete from record_chunks where record_id = ?", [id]);
}

/** Builds chunks for records ingested before the chunk index existed. */
export async function backfillChunks(db: Db, workspaceId?: string) {
  const rows = await db.all<{ id: string; workspace_id: string; source_id: string; title: string; redacted_content: string; lineage: string }>(`select r.id, r.workspace_id, r.source_id, r.title, r.redacted_content, r.lineage from catalog_records r
    where r.removed_at is null ${workspaceId ? "and r.workspace_id = ?" : ""} and not exists (select 1 from record_chunks c where c.record_id = r.id)`, (workspaceId ? [workspaceId] : []));
  let chunks = 0;
  for (const row of rows) {
    let locator = row.title;
    try { locator = (JSON.parse(row.lineage) as { sourceLocator?: string }).sourceLocator ?? row.title; } catch { /* keep title */ }
    chunks += await replaceChunks(db, { workspaceId: row.workspace_id, sourceId: row.source_id, recordId: row.id, locator, title: row.title, redacted: row.redacted_content || "" });
  }
  return { records: rows.length, chunks };
}
