import Database from "better-sqlite3";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { Client } from "pg";
import { CONNECTOR_LIMITS, ConnectorError, enforceRecordLimit, friendlyDatabaseError, limitedQuery, stripBom } from "./connector-limits.ts";
import { isSupportedFile, parseFileBuffer, pickEntityKeys, recordFromObject } from "./document-parsers.ts";

export const sourcesRoot = path.join(process.cwd(), "data", "sources");

export type IngestedRecord = { sourceLocator: string; title: string; content: string; fields: string[]; domain: "structured" | "semi-structured" | "unstructured"; entityKeys: Record<string, string>; allowedPrincipals?: string[] };
/** Result of an incremental read: `complete` means the reader saw the whole source, so missing records may be soft-deleted. */
export type SourceRead = { records: IngestedRecord[]; complete: boolean; cursor?: string };

function resolveWithinSourcesRoot(locator: string) {
  const resolved = path.resolve(sourcesRoot, locator);
  if (resolved !== sourcesRoot && !resolved.startsWith(sourcesRoot + path.sep)) throw new ConnectorError("Source locator must stay within the local sources root.", false);
  return resolved;
}

/** Locator may be `file.db` (table `orders`) or `file.db#table`. */
export async function readSqliteSource(locator: string, defaultTable = "orders"): Promise<IngestedRecord[]> {
  const [file, tableFromLocator] = locator.split("#");
  const table = tableFromLocator || defaultTable;
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(table)) throw new ConnectorError("Invalid table name.", false);
  const resolved = resolveWithinSourcesRoot(file);
  const db = new Database(resolved, { readonly: true, fileMustExist: true });
  try {
    const rows = enforceRecordLimit(db.prepare(`select * from ${table} limit ?`).all(CONNECTOR_LIMITS.maxRecords + 1) as Record<string, unknown>[]);
    return rows.map((row, index) => ({ sourceLocator: `${table}#${index + 1}`, title: `${table} row ${index + 1}`, content: Object.entries(row).map(([key, value]) => `${key}: ${value}`).join(". "), fields: Object.keys(row), domain: "structured" as const, entityKeys: pickEntityKeys(row) }));
  } finally {
    db.close();
  }
}

export async function readJsonSource(locator: string): Promise<IngestedRecord[]> {
  const resolved = resolveWithinSourcesRoot(locator);
  let rows: unknown;
  try { rows = JSON.parse(stripBom(await readFile(resolved, "utf8"))); } catch (error) { throw new ConnectorError(`Could not parse ${path.basename(resolved)} as JSON: ${error instanceof Error ? error.message : "invalid JSON"}.`, false); }
  if (!Array.isArray(rows)) throw new ConnectorError("JSON source must contain an array of records.", false);
  enforceRecordLimit(rows);
  return (rows as Record<string, unknown>[]).map((row, index) => ({ sourceLocator: `${path.basename(resolved)}#${index + 1}`, title: typeof row.title === "string" ? row.title : `Event ${index + 1}`, content: typeof row.note === "string" ? row.note : JSON.stringify(row), fields: Object.keys(row), domain: "semi-structured" as const, entityKeys: pickEntityKeys(row) }));
}

export async function readDocumentSource(locator: string): Promise<IngestedRecord[]> {
  const resolved = resolveWithinSourcesRoot(locator);
  const files = await readdir(resolved, { withFileTypes: true });
  const records: IngestedRecord[] = [];
  for (const file of files.filter((entry) => entry.isFile() && isSupportedFile(entry.name))) {
    const buffer = await readFile(path.join(resolved, file.name));
    if (/\.(txt|md)$/i.test(file.name)) records.push({ sourceLocator: file.name, title: file.name, content: stripBom(buffer.toString("utf8")), fields: [], domain: "unstructured", entityKeys: {} });
    else records.push(...await parseFileBuffer(file.name, buffer));
  }
  return enforceRecordLimit(records);
}

type PgLike = { connect(): Promise<unknown>; query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>; end(): Promise<void> };
export type PostgresOptions = { keyColumn?: string; cursorColumn?: string; lastCursor?: string; clientFactory?: (connectionString: string) => PgLike };

/**
 * Trust boundary: connectionString/query are configured by a workspace admin, never taken from end-user question text.
 * Reads run inside a READ ONLY transaction with a statement timeout and a row cap enforced by the database.
 */
export async function readPostgresSource(connectionString: string, query: string, options: PostgresOptions = {}): Promise<SourceRead> {
  const columnPattern = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
  if (options.cursorColumn && !columnPattern.test(options.cursorColumn)) throw new ConnectorError("Invalid cursor column name.", false);
  const client = options.clientFactory?.(connectionString) ?? new Client({ connectionString, connectionTimeoutMillis: CONNECTOR_LIMITS.requestTimeoutMs, ssl: /sslmode=require/i.test(connectionString) ? { rejectUnauthorized: false } : undefined });
  try { await client.connect(); } catch (error) { throw friendlyDatabaseError(error); }
  try {
    await client.query("begin read only");
    await client.query(`set local statement_timeout = ${Math.max(1000, Math.floor(CONNECTOR_LIMITS.queryTimeoutMs))}`);
    const incremental = Boolean(options.cursorColumn && options.lastCursor);
    let sql = limitedQuery(query);
    const values: unknown[] = [];
    if (options.cursorColumn) {
      const inner = sql.replace(/ limit \d+$/, "");
      sql = `${inner}${incremental ? ` where "${options.cursorColumn}" > $1` : ""} order by "${options.cursorColumn}" limit ${CONNECTOR_LIMITS.maxRecords + 1}`;
      if (incremental) values.push(options.lastCursor);
    }
    const result = await client.query(sql, values);
    await client.query("commit");
    // With a cursor, oversized reads are batched across syncs instead of failing.
    const rows = options.cursorColumn ? result.rows.slice(0, CONNECTOR_LIMITS.maxRecords) : enforceRecordLimit(result.rows);
    const records = rows.map((row, index) => recordFromObject(row, rowLocator(row, index, options.keyColumn), options.keyColumn && row[options.keyColumn] !== undefined ? `Row ${row[options.keyColumn]}` : `Row ${index + 1}`, "structured"));
    const last = options.cursorColumn && rows.length > 0 ? rows[rows.length - 1][options.cursorColumn] : undefined;
    return { records, complete: !incremental && result.rows.length <= CONNECTOR_LIMITS.maxRecords, cursor: last === undefined ? options.lastCursor : last instanceof Date ? last.toISOString() : String(last) };
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    throw friendlyDatabaseError(error);
  } finally {
    await client.end().catch(() => undefined);
  }
}

export function rowLocator(row: Record<string, unknown>, index: number, keyColumn?: string) {
  const key = keyColumn ? row[keyColumn] : undefined;
  return key === undefined || key === null ? `row/${index + 1}` : `key/${String(key)}`;
}
