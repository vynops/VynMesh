import { createHash } from "node:crypto";
import { dataRoot, getDb, withTransaction } from "@/lib/db";
import { getLakeStorage } from "@/lib/lake-storage";
import { readDocumentSource, readJsonSource, readPostgresSource, readSqliteSource, type IngestedRecord, type SourceRead } from "@/lib/connectors";
import { readFileSource, readMicrosoftSource, readRestSource, readS3Source, readSnowflakeSource } from "@/lib/connector-adapters";
import { ConnectorError } from "@/lib/connector-limits";
import { applyRecords } from "@/lib/catalog-writer";
import { enqueueJob } from "@/lib/sync-jobs";
import { getEmbeddingRuntime } from "@/lib/settings-store";
import { decryptConfig, encryptConfig } from "@/lib/secrets";
import { maskRecordColumns, parseMaskedColumns } from "@/lib/governance";

export type SourceRow = { id: string; workspace_id: string; name: string; kind: string; locator: string; secret_config: string | null; sync_cursor?: string | null; masked_columns?: string | null };
export type IngestionResult = { sourceId: string; recordsRead: number; recordsWritten: number; added: number; updated: number; unchanged: number; removed: number; chunksWritten: number; schemaVersion: string; rawLocator: string; completedAt: string };

const MAX_ATTEMPTS = 3;

function delay(ms: number) { return new Promise((resolve) => setTimeout(resolve, ms)); }

async function readSource(source: SourceRow): Promise<SourceRead> {
  const full = (records: IngestedRecord[]): SourceRead => ({ records, complete: true });
  if (source.kind === "sqlite") return full(await readSqliteSource(source.locator));
  if (source.kind === "json") return full(await readJsonSource(source.locator));
  if (source.kind === "file") return full(await readFileSource(source.locator));
  if (source.kind === "document") return full(await readDocumentSource(source.locator));
  const config = decryptConfig(source.secret_config ?? "");
  if (source.kind === "postgres") {
    if (!config.connectionString || !config.query) throw new ConnectorError("This source is missing its database connection details.", false);
    return readPostgresSource(config.connectionString, config.query, { keyColumn: config.keyColumn || undefined, cursorColumn: config.cursorColumn || undefined, lastCursor: source.sync_cursor ?? undefined });
  }
  if (source.kind === "rest" && !config.url) config.url = source.locator;
  if (source.kind === "s3" && !config.bucket) config.bucket = source.locator;
  if (source.kind === "sharepoint" && !config.endpoint) config.endpoint = source.locator;
  if (source.kind === "s3") return full(await readS3Source(config));
  if (source.kind === "rest") return full(await readRestSource(config));
  if (source.kind === "sharepoint") return full(await readMicrosoftSource(config, "sharepoint"));
  if (source.kind === "onedrive") return full(await readMicrosoftSource(config, "onedrive"));
  if (source.kind === "snowflake") return full(await readSnowflakeSource(config));
  throw new ConnectorError(`Unsupported source kind: ${source.kind}`, false);
}

/** Retries transient failures only; configuration/permission errors fail fast with a clear message. */
async function readSourceWithRetry(source: SourceRow): Promise<SourceRead> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      return await readSource(source);
    } catch (error) {
      lastError = error;
      if (error instanceof ConnectorError && !error.retryable) break;
      if (attempt < MAX_ATTEMPTS) await delay(300 * attempt);
    }
  }
  throw lastError instanceof Error ? lastError : new Error("Ingestion failed after retries.");
}

export async function ingestSource(workspaceId: string, userId: string, sourceId: string): Promise<IngestionResult> {
  const db = getDb();
  const source = db.prepare("select id, workspace_id, name, kind, locator, secret_config, sync_cursor, masked_columns from sources where id = ? and workspace_id = ? and deleted_at is null").get(sourceId, workspaceId) as SourceRow | undefined;
  if (!source) throw new Error("Source not found in this workspace.");

  let read: SourceRead;
  try {
    read = await readSourceWithRetry(source);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Ingestion failed.";
    db.prepare("update sources set status = 'attention', last_error = ? where id = ? and workspace_id = ?").run(message, sourceId, workspaceId);
    db.prepare("insert into dead_letters (workspace_id, source_id, error, attempt) values (?, ?, ?, ?)").run(workspaceId, sourceId, message, MAX_ATTEMPTS);
    db.prepare("insert into audit_events (workspace_id, user_id, action, resource_type, resource_id, details) values (?, ?, ?, ?, ?, ?)").run(workspaceId, userId, "Source ingestion failed", "source", sourceId, JSON.stringify({ error: message }));
    throw error instanceof Error ? error : new Error(message);
  }

  // Masked columns never reach the lake, catalog, or index; a policy change alters content hashes so records are rewritten.
  const maskedColumns = parseMaskedColumns(source.masked_columns);
  const records = maskedColumns.length ? read.records.map((record) => maskRecordColumns(record, maskedColumns)) : read.records;
  const originals = protectOriginals(read.records, records);
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const lake = getLakeStorage(dataRoot);
  const rawLocator = lake.put(`raw/${sourceId}/${timestamp}.json`, JSON.stringify(records, null, 2));
  const curatedDir = `curated/${sourceId}`;

  const schemaVersion = schemaFingerprint(records);
  const applied = withTransaction(() => {
    const result = applyRecords(db, { workspaceId, sourceId, sourceName: source.name, records, complete: read.complete, rawLocator, curatedDir, schemaVersion, originals, writeCurated: (key, body) => lake.put(key, body) });
    db.prepare("update sources set last_sync = datetime('now'), status = 'connected', last_error = null, sync_cursor = ? where id = ? and workspace_id = ?").run(read.cursor ?? null, sourceId, workspaceId);
    db.prepare("insert into audit_events (workspace_id, user_id, action, resource_type, resource_id, details) values (?, ?, ?, ?, ?, ?)").run(workspaceId, userId, "Source ingested", "source", sourceId, JSON.stringify({ recordsRead: records.length, ...result, schemaVersion }));
    return result;
  });

  try { await lake.flush(); }
  catch (error) {
    const message = `Catalog updated but the lake write failed: ${error instanceof Error ? error.message : "unknown error"}`;
    db.prepare("update sources set status = 'attention', last_error = ? where id = ? and workspace_id = ?").run(message, sourceId, workspaceId);
    throw new Error(message);
  }

  if (applied.chunksWritten > 0 && getEmbeddingRuntime(workspaceId)) enqueueJob(db, { workspaceId, kind: "embed", requestedBy: userId });
  return { sourceId, recordsRead: records.length, recordsWritten: applied.added + applied.updated, ...applied, schemaVersion, rawLocator, completedAt: new Date().toISOString() };
}

export async function testSourceConnection(workspaceId: string, sourceId: string) {
  const db = getDb();
  const source = db.prepare("select id, workspace_id, name, kind, locator, secret_config, sync_cursor from sources where id = ? and workspace_id = ? and deleted_at is null").get(sourceId, workspaceId) as SourceRow | undefined;
  if (!source) throw new Error("Source not found in this workspace.");
  try {
    const read = await readSourceWithRetry({ ...source, sync_cursor: null });
    db.prepare("update sources set status = 'connected', last_error = null where id = ? and workspace_id = ?").run(sourceId, workspaceId);
    return { sourceId, sourceName: source.name, recordsAvailable: read.records.length };
  } catch (error) {
    db.prepare("update sources set status = 'attention', last_error = ? where id = ? and workspace_id = ?").run(error instanceof Error ? error.message : "Connection test failed.", sourceId, workspaceId);
    throw error;
  }
}

export async function testConnectorConfiguration(kind: string, locator: string, config: Record<string, string>) {
  const source: SourceRow = { id: "connection-test", workspace_id: "connection-test", name: "Connection test", kind, locator, secret_config: encryptConfig(config) };
  const read = await readSourceWithRetry(source);
  return { recordsAvailable: read.records.length };
}

/** Encrypts pre-masking title/content so authorised roles can reveal them later; without an encryption key, originals are not kept. */
function protectOriginals(originalRecords: IngestedRecord[], maskedRecords: IngestedRecord[]) {
  const originals = new Map<string, { encrypted: string; digest: string }>();
  maskedRecords.forEach((masked, index) => {
    const original = originalRecords[index];
    if (masked === original || (masked.content === original.content && masked.title === original.title)) return;
    const plain = { title: original.title, content: original.content };
    try { originals.set(original.sourceLocator, { encrypted: encryptConfig(plain), digest: createHash("sha256").update(JSON.stringify(plain)).digest("hex") }); }
    catch { /* No CONNECTOR_CONFIG_KEY: masked values stay unrecoverable, which is the safe default. */ }
  });
  return originals;
}

function schemaFingerprint(records: IngestedRecord[]) { return Buffer.from([...new Set(records.flatMap((record) => record.fields))].sort().join("|")).toString("hex").slice(0, 16); }
