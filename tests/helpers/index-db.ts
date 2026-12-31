import { applyRecords } from "../../src/lib/catalog-writer.ts";
import type { IngestedRecord } from "../../src/lib/connectors.ts";
import { normalize } from "../../src/lib/embeddings.ts";
import { migratePlatformSchema, SCHEMA_SQL } from "../../src/lib/schema.ts";
import { execDdl } from "../../src/lib/sql/dialect.ts";
import type { Db } from "../../src/lib/sql/types.ts";
import { createTestDb } from "./test-db.ts";

export { createTestDb, testDialect } from "./test-db.ts";

export async function createIndexDb() {
  const db = await createTestDb();
  await execDdl(db, SCHEMA_SQL);
  await migratePlatformSchema(db);
  await db.run("insert into workspaces (id, name) values ('ws', 'Test')");
  return db;
}

export async function addSource(db: Db, id: string, name = id, extra: { syncIntervalMinutes?: number; lastSync?: string } = {}) {
  await db.run("insert into sources (id, workspace_id, name, kind, locator, sync_interval_minutes, last_sync) values (?, 'ws', ?, 'file', ?, ?, ?)", [id, name, `${id}.json`, extra.syncIntervalMinutes ?? 0, extra.lastSync ?? null]);
}

export function ingest(db: Db, sourceId: string, records: IngestedRecord[], complete = true) {
  return db.transaction(() => applyRecords(db, { workspaceId: "ws", sourceId, sourceName: sourceId, records, complete, rawLocator: "raw", curatedDir: "curated", schemaVersion: "test", writeCurated: () => undefined }));
}

export function doc(locator: string, content: string, title = locator): IngestedRecord {
  return { sourceLocator: locator, title, content, fields: [], domain: "unstructured", entityKeys: {} };
}

const SYNONYMS: Record<string, string> = { vacation: "leave", holiday: "leave", pto: "leave", salary: "pay", salaries: "pay", paid: "pay", payroll: "pay", wage: "pay", laptop: "device", laptops: "device", computer: "device", reimbursement: "expense", expenses: "expense", refund: "return", refunds: "return", returns: "return" };
const CONCEPTS = new Set([...Object.values(SYNONYMS), "leave", "device"]);

/** Deterministic bag-of-words embedder; synonym "concepts" are weighted like a real model's salient meaning so semantic matches work offline. */
export function fakeEmbed(text: string, dimensions = 128) {
  const vector = new Float32Array(dimensions);
  for (const raw of text.toLowerCase().match(/[a-z0-9]{3,}/g) ?? []) {
    const token = SYNONYMS[raw] ?? raw;
    let hash = 2166136261;
    for (const char of token) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
    vector[Math.abs(hash) % dimensions] += CONCEPTS.has(token) ? 4 : 1;
  }
  return normalize(vector);
}

export const fakeEmbedder = async (texts: string[]) => texts.map((text) => fakeEmbed(text));
