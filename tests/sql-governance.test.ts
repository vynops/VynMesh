import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { guardSql } from "../src/lib/sql-guard.ts";
import { formatSqlEvidence, introspect, isAnalyticalQuestion, runGuardedQuery, sqliteTarget, type SqlTarget } from "../src/lib/text-to-sql.ts";
import { auditToCsv, canAccessSource, maskRecordColumns, parseMaskedColumns, restrictSourceFilter } from "../src/lib/governance.ts";
import { detectConflicts } from "../src/lib/answering.ts";
import type { RetrievedChunk } from "../src/lib/retrieval.ts";
import { MIGRATIONS, runMigrations } from "../src/lib/schema.ts";
import { columnNames, tableExists } from "../src/lib/sql/dialect.ts";
import { createTestDb } from "./helpers/test-db.ts";

test("Snowflake text-to-SQL sets a timeout, wraps the admin query, masks results, and closes", async () => {
  const executed: string[] = [];
  let closed = 0;
  const target: SqlTarget = { kind: "snowflake", sourceId: "s", sourceName: "warehouse", query: "select * from sales", maskedColumns: ["email"], config: { account: "a", username: "u", password: "p" },
    runnerFactory: async () => ({ run: async (sql) => { executed.push(sql); return sql.startsWith("alter") ? [] : [{ region: "EU", email: "x@y.com", total: 5 }]; }, close: () => { closed += 1; } }) };
  const result = await runGuardedQuery(target, "select region, email, sum(amount) as total from source group by region, email");
  assert.match(executed[0], /STATEMENT_TIMEOUT_IN_SECONDS/);
  assert.match(executed[3], /^with source as \(select "region", '\[masked\]' as "email", "total" from \(select \* from sales\) vynmesh_masked\) select \* from \(/);
  assert.deepEqual(result.rows, [{ region: "EU", email: "[masked]", total: 5 }]);
  assert.equal(closed, 2);
  await assert.rejects(runGuardedQuery(target, "delete from source"), /rejected/);
});

test("SQL guard accepts analytical selects over source", () => {
  for (const sql of [
    "SELECT region, SUM(amount) AS total FROM source GROUP BY region ORDER BY total DESC;",
    "select count(*) from source where status = 'open'",
    "select extract(year from created_at) as y, count(*) from source group by 1",
    "select a.id from source a join source b on a.parent = b.id where b.status in (select status from source)",
    "```sql\nselect substring(name from 1 for 3) from source\n```",
  ]) assert.equal(guardSql(sql).ok, true, sql);
});

test("SQL guard rejects writes, other tables, system catalogs and unsafe functions", () => {
  for (const sql of [
    "delete from source",
    "select * from source; drop table source",
    "select * from users",
    "select * from source, pg_shadow",
    "select * from source join secrets on 1=1",
    "select pg_read_file('/etc/passwd') from source",
    "select load_extension('x') from source",
    "with x as (select 1) select * from source",
    "select * from source -- comment",
    "select * from information_schema.tables",
    "select * from public.orders",
    "select 1",
    "select * into copy_table from source",
  ]) assert.equal(guardSql(sql).ok, false, sql);
});

test("analytical intent detection", () => {
  assert.equal(isAnalyticalQuestion("What is the total order amount by region?"), true);
  assert.equal(isAnalyticalQuestion("How many invoices are overdue?"), true);
  assert.equal(isAnalyticalQuestion("What does the finance circular say about travel?"), false);
});

test("guarded SQL runs read-only on SQLite with masking and the admin-defined table only", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "vynmesh-sql-"));
  try {
    const db = new Database(path.join(dir, "shop.db"));
    db.exec("create table orders (id integer, region text, amount real, email text, ssn text); create table secrets (value text)");
    const insert = db.prepare("insert into orders values (?, ?, ?, ?, ?)");
    insert.run(1, "north", 100, "a@example.com", "123-45-6789");
    insert.run(2, "north", 50, "b@example.com", "987-65-4321");
    insert.run(3, "south", 70, "c@example.com", "111-22-3333");
    db.prepare("insert into secrets values ('top')").run();
    db.close();
    const target: SqlTarget = { kind: "sqlite", sourceId: "s1", sourceName: "orders", maskedColumns: ["ssn"], ...sqliteTarget(dir, "shop.db#orders") };

    const schema = await introspect(target);
    assert.deepEqual(schema.columns.map((column) => column.name), ["id", "region", "amount", "email", "ssn"]);
    assert.equal(schema.sample[0].ssn, "[masked]");
    assert.equal(schema.sample[0].email, "[redacted]");

    const result = await runGuardedQuery(target, "select region, sum(amount) as total from source group by region order by total desc");
    assert.deepEqual(result.rows, [{ region: "north", total: 150 }, { region: "south", total: 70 }]);
    assert.match(formatSqlEvidence(result), /north \| 150/);

    const listed = await runGuardedQuery(target, "select id, ssn from source order by id");
    assert.ok(listed.rows.every((row) => row.ssn === "[masked]"));
    const aliased = await runGuardedQuery(target, "select max(ssn) as top, upper(ssn) as u from source");
    assert.deepEqual(aliased.rows, [{ top: "[masked]", u: "[MASKED]" }]);
    await assert.rejects(runGuardedQuery(target, "select * from secrets"), /rejected/);
    assert.throws(() => sqliteTarget(dir, "../outside.db#orders"), /sources root/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("role-based source access never widens a requested filter", () => {
  assert.equal(canAccessSource("viewer", "viewer"), true);
  assert.equal(canAccessSource("viewer", "analyst"), false);
  assert.equal(canAccessSource("admin", "analyst"), true);
  assert.equal(canAccessSource("unknown", "viewer"), false);
  assert.deepEqual(restrictSourceFilter(["a", "secret"], ["a", "b"]), ["a"]);
  assert.deepEqual(restrictSourceFilter(undefined, ["a", "b"]), ["a", "b"]);
});

test("column masking covers row text, JSON, entity keys and titles", () => {
  const row = maskRecordColumns({ title: "Row C-42", content: "customer_id: C-42. salary: 120000.50. note: paid. on time. region: north", fields: ["customer_id", "salary", "note", "region"], entityKeys: { customer_id: "C-42" } }, ["salary", "customer_id"]);
  assert.equal(row.content, "customer_id: [masked]. salary: [masked]. note: paid. on time. region: north");
  assert.deepEqual(row.entityKeys, {});
  assert.equal(row.title, "Row [masked]");
  const json = maskRecordColumns({ content: JSON.stringify({ salary: 5, name: "x" }), fields: ["salary", "name"], entityKeys: {} }, ["SALARY"]);
  assert.equal(json.content, "{\"salary\":\"[masked]\",\"name\":\"x\"}");
  assert.deepEqual(parseMaskedColumns("salary, ssn ,bad;drop"), ["salary", "ssn"]);
});

test("audit CSV escapes quotes and neutralises spreadsheet formulas", () => {
  const csv = auditToCsv([{ id: 1, created_at: "2026-12-30 10:00:00", user_email: "a@b.co", action: "=HYPERLINK(\"x\")", resource_type: "source", resource_id: null, details: "{\"a\":1}" }]);
  assert.match(csv, /^id,created_at_utc,user,action/);
  assert.match(csv, /"'=HYPERLINK\(""x""\)"/);
  assert.match(csv, /"\{""a"":1\}"/);
});

function chunk(index: number, sourceId: string, text: string): RetrievedChunk {
  return { chunkId: `c${index}`, recordId: `r${index}`, sourceId, sourceName: sourceId, title: "t", domain: "structured", location: "row", text, score: 1, relevance: 50, coverage: 1 };
}

test("conflict detection flags disagreeing values for the same entity only", () => {
  const warnings = detectConflicts([
    chunk(1, "erp", "order_id: 1042. status: shipped. amount: 500"),
    chunk(2, "crm", "order_id: 1042. status: pending. amount: 500"),
    chunk(3, "crm", "order_id: 2000. status: cancelled"),
  ]);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /status for order_id 1042: "shipped" \[1\] vs "pending" \[2\]/);
  assert.deepEqual(detectConflicts([chunk(1, "a", "order_id: 1. status: open"), chunk(2, "b", "order_id: 2. status: closed")]), []);
});

test("lake storage rejects keys that escape the lake root", async () => {
  const { LocalLakeStorage, assertLakeKey } = await import("../src/lib/lake-storage.ts");
  const dir = mkdtempSync(path.join(tmpdir(), "vynmesh-lake-"));
  try {
    const lake = new LocalLakeStorage(dir);
    const locator = lake.put("raw/source-1/a.json", "{}");
    assert.ok(locator.startsWith(dir));
    assert.deepEqual(lake.stats(), { rawObjects: 1, curatedObjects: 0, bytes: 2 });
    for (const bad of ["../x.json", "raw/../../x", "/abs", "raw\\x", "raw//x"]) assert.throws(() => assertLakeKey(bad), /Invalid lake key/, bad);
    lake.removePrefix("raw/source-1");
    assert.equal(lake.stats().rawObjects, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("versioned migrations apply once, in order, and roll back on failure", async () => {
  const db = await createTestDb();
  await db.exec("create table sources (id text primary key); create table catalog_records (id text primary key); create table workspace_settings (workspace_id text primary key); create table investigations (id text primary key); create table audit_events (workspace_id text, created_at text)");
  assert.deepEqual(await runMigrations(db), MIGRATIONS.map((migration) => migration.version));
  assert.deepEqual(await runMigrations(db), []);
  const columns = await columnNames(db, "sources");
  assert.ok(columns.includes("access_role") && columns.includes("masked_columns"));
  await assert.rejects(async () => runMigrations(db, [...MIGRATIONS, { version: 99, name: "broken", async up(database) { await database.exec("create table half (x text)"); await database.exec("not sql"); } }]), /migration 99/);
  assert.equal(await tableExists(db, "half"), false);
  await db.close();
});
