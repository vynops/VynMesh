#!/usr/bin/env node
// Copies a VynMesh SQLite database into PostgreSQL. The SQLite file is opened read-only and never changed.
//
//   1. Start VynMesh once with VYNMESH_DATABASE_URL set (creates the PostgreSQL schema), then stop it.
//   2. node scripts/migrate-sqlite-to-postgres.mjs --from data/vynmesh.db --to postgres://user:pass@host/db [--replace]
//
// Existing PostgreSQL rows in the copied tables are replaced. --replace is required when the target already
// holds sources or catalog records (anything beyond the seed data written on first start).
import Database from "better-sqlite3";
import pg from "pg";

const args = process.argv.slice(2);
const option = (name) => { const index = args.indexOf(name); return index === -1 ? undefined : args[index + 1]; };
const from = option("--from") ?? "data/vynmesh.db";
const to = option("--to") ?? process.env.VYNMESH_DATABASE_URL;
const replace = args.includes("--replace");
if (!to) fail("Pass --to postgres://... or set VYNMESH_DATABASE_URL.");

const FTS_SHADOW = /_fts_(data|idx|content|docsize|config)$/;
const BATCH_ROWS = 500;

function fail(message) { console.error(`migrate: ${message}`); process.exit(1); }
const quote = (name) => `"${name.replace(/"/g, '""')}"`;

const source = new Database(from, { readonly: true, fileMustExist: true });
const client = new pg.Client({ connectionString: to });
await client.connect();

try {
  const targetTables = new Set((await client.query("select table_name from information_schema.tables where table_schema = current_schema()")).rows.map((row) => row.table_name));
  if (!targetTables.has("schema_migrations")) fail("The target has no VynMesh schema. Start VynMesh once with VYNMESH_DATABASE_URL pointing at it, stop it, then rerun.");
  const sourceVersions = source.prepare("select version from schema_migrations").all().map((row) => Number(row.version));
  const targetVersions = new Set((await client.query("select version from schema_migrations")).rows.map((row) => Number(row.version)));
  const missing = sourceVersions.filter((version) => !targetVersions.has(version));
  if (missing.length) fail(`The target schema is older than the source (missing migrations ${missing.join(", ")}). Start the current VynMesh version against it first.`);
  if (!replace) {
    for (const table of ["sources", "catalog_records"]) {
      if (targetTables.has(table) && Number((await client.query(`select count(*) as n from ${table}`)).rows[0].n) > 0) fail(`The target already has rows in ${table}. Rerun with --replace to overwrite it.`);
    }
  }

  const tables = source.prepare("select name from sqlite_master where type = 'table' and name not like 'sqlite_%' order by name").all()
    .map((row) => row.name).filter((name) => !FTS_SHADOW.test(name));
  const skipped = tables.filter((name) => !targetTables.has(name));
  const copied = orderByForeignKeys(tables.filter((name) => targetTables.has(name)));
  if (skipped.length) console.warn(`migrate: not in the target schema, skipped: ${skipped.join(", ")}`);

  await client.query("begin");
  await client.query(`truncate table ${copied.map(quote).join(", ")} restart identity cascade`);
  const counts = [];
  for (const table of copied) {
    const targetColumns = (await client.query("select column_name, is_generated, is_identity from information_schema.columns where table_schema = current_schema() and table_name = $1", [table])).rows;
    const writable = new Set(targetColumns.filter((column) => column.is_generated !== "ALWAYS").map((column) => column.column_name));
    const columns = source.prepare(`select * from ${quote(table)} limit 0`).columns().map((column) => column.name).filter((name) => writable.has(name));
    let total = 0;
    let batch = [];
    const flush = async () => {
      if (!batch.length) return;
      const values = [];
      const rows = batch.map((row) => `(${columns.map((column) => { values.push(row[column] ?? null); return `$${values.length}`; }).join(", ")})`);
      await client.query(`insert into ${quote(table)} (${columns.map(quote).join(", ")}) values ${rows.join(", ")}`, values);
      total += batch.length;
      batch = [];
    };
    const rowsPerBatch = Math.max(1, Math.min(BATCH_ROWS, Math.floor(60000 / Math.max(columns.length, 1))));
    for (const row of source.prepare(`select ${columns.map(quote).join(", ")} from ${quote(table)}`).iterate()) {
      batch.push(row);
      if (batch.length >= rowsPerBatch) await flush();
    }
    await flush();
    for (const column of targetColumns.filter((item) => item.is_identity === "YES")) {
      await client.query(`select setval(pg_get_serial_sequence($1, $2), coalesce((select max(${quote(column.column_name)}) from ${quote(table)}), 0) + 1, false)`, [table, column.column_name]);
    }
    counts.push({ table, expected: source.prepare(`select count(*) as n from ${quote(table)}`).get().n, copied: total });
  }

  const hasVectors = (await client.query("select 1 from information_schema.columns where table_schema = current_schema() and table_name = 'record_chunks' and column_name = 'embedding_vec'")).rowCount > 0;
  if (hasVectors) {
    for (const row of source.prepare("select id, embedding from record_chunks where embedding is not null").iterate()) {
      const vector = new Float32Array(row.embedding.buffer.slice(row.embedding.byteOffset, row.embedding.byteOffset + row.embedding.byteLength));
      await client.query("update record_chunks set embedding_vec = $1::vector where id = $2", [`[${Array.from(vector).join(",")}]`, row.id]);
    }
  }

  for (const entry of counts) {
    entry.target = Number((await client.query(`select count(*) as n from ${quote(entry.table)}`)).rows[0].n);
  }
  const mismatched = counts.filter((entry) => entry.target !== entry.expected);
  if (mismatched.length) {
    await client.query("rollback");
    fail(`row counts differ, nothing was changed: ${mismatched.map((entry) => `${entry.table} ${entry.target}/${entry.expected}`).join(", ")}`);
  }
  await client.query("commit");
  for (const entry of counts) console.log(`${entry.table.padEnd(32)} ${entry.target}`);
  console.log(`migrate: copied ${counts.length} tables from ${from}. Set VYNMESH_DATABASE_URL and restart VynMesh to use PostgreSQL.`);
} catch (error) {
  await client.query("rollback").catch(() => undefined);
  fail(error instanceof Error ? error.message : String(error));
} finally {
  await client.end().catch(() => undefined);
  source.close();
}

/** Parents before children, so foreign keys hold while rows are inserted. */
function orderByForeignKeys(names) {
  const set = new Set(names);
  const parents = new Map(names.map((name) => [name, source.prepare(`pragma foreign_key_list(${quote(name)})`).all().map((key) => key.table).filter((parent) => set.has(parent) && parent !== name)]));
  const ordered = [];
  const state = new Map();
  const visit = (name) => {
    if (state.get(name) === "done" || state.get(name) === "visiting") return;
    state.set(name, "visiting");
    for (const parent of parents.get(name)) visit(parent);
    state.set(name, "done");
    ordered.push(name);
  };
  names.forEach(visit);
  return ordered;
}
