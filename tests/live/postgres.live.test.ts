import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { Client } from "pg";
import { readPostgresSource } from "../../src/lib/connectors.ts";
import { introspect, runGuardedQuery, type SqlTarget } from "../../src/lib/text-to-sql.ts";
import { liveEnv, runId } from "./live-env.ts";

const { skip, env } = liveEnv("postgres", ["VYNMESH_LIVE_PG_URL"]);
const schema = runId.replace(/-/g, "_");

describe("PostgreSQL connector (live)", { skip }, () => {
  const url = env.VYNMESH_LIVE_PG_URL;
  const admin = new Client({ connectionString: url });
  const table = `${schema}.customers`;

  before(async () => {
    await admin.connect();
    await admin.query(`create schema ${schema}`);
    await admin.query(`create table ${table} (id int primary key, name text, email text, region text, spend numeric, updated_at timestamptz)`);
    await admin.query(`create sequence ${schema}.probe`);
    await admin.query(`insert into ${table} values
      (1, 'Acme', 'ops@acme.example', 'EU', 120, '2026-01-01T00:00:00Z'),
      (2, 'Globex', 'it@globex.example', 'US', 300, '2026-01-02T00:00:00Z'),
      (3, 'Initech', 'pm@initech.example', 'EU', 80, '2026-01-03T00:00:00Z')`);
  });
  after(async () => {
    await admin.query(`drop schema if exists ${schema} cascade`).catch(() => undefined);
    await admin.end();
  });

  it("reads every row with stable key locators", async () => {
    const read = await readPostgresSource(url, `select * from ${table}`, { keyColumn: "id" });
    assert.equal(read.complete, true);
    assert.deepEqual(read.records.map((record) => record.sourceLocator).sort(), ["key/1", "key/2", "key/3"]);
    assert.match(read.records.find((record) => record.sourceLocator === "key/2")!.content, /Globex/);
  });

  it("reads incrementally from a cursor column", async () => {
    const first = await readPostgresSource(url, `select * from ${table}`, { keyColumn: "id", cursorColumn: "updated_at" });
    assert.equal(first.records.length, 3);
    assert.ok(first.cursor);
    await admin.query(`insert into ${table} values (4, 'Umbrella', 'x@umbrella.example', 'APAC', 50, '2026-01-04T00:00:00Z')`);
    const next = await readPostgresSource(url, `select * from ${table}`, { keyColumn: "id", cursorColumn: "updated_at", lastCursor: first.cursor });
    assert.equal(next.complete, false, "incremental reads are merged, not treated as a full snapshot");
    assert.deepEqual(next.records.map((record) => record.sourceLocator), ["key/4"]);
    await admin.query(`delete from ${table} where id = 4`);
  });

  it("runs admin queries inside a read-only transaction", async () => {
    await assert.rejects(readPostgresSource(url, `select nextval('${schema}.probe') as n`));
    const { rows } = await admin.query(`select is_called from ${schema}.probe`);
    assert.equal(rows[0].is_called, false, "the sequence must not have advanced");
  });

  describe("text-to-SQL", () => {
    const target: SqlTarget = { kind: "postgres", sourceId: "pg", sourceName: "Customers", connectionString: url, query: `select * from ${table}`, maskedColumns: ["EMAIL"] };

    it("introspects with masked samples", async () => {
      const schemaInfo = await introspect(target);
      assert.ok(schemaInfo.columns.some((column) => column.name === "email"));
      assert.ok(schemaInfo.sample.every((row) => row.email === "[masked]"));
    });

    it("answers aggregates", async () => {
      const result = await runGuardedQuery(target, "select region, count(*) as n, sum(spend) as total from source group by region order by region");
      assert.deepEqual(result.rows.map((row) => [row.region, Number(row.n), Number(row.total)]), [["EU", 2, 200], ["US", 1, 300]]);
    });

    it("keeps masked columns masked through aliases and expressions", async () => {
      const result = await runGuardedQuery(target, "select email as contact, upper(email) as shout from source order by id");
      assert.equal(result.rows.length, 3);
      assert.ok(result.rows.every((row) => !String(row.contact).includes("@") && !String(row.shout).includes("@")));
    });

    it("rejects writes", async () => {
      await assert.rejects(runGuardedQuery(target, "delete from source"), /rejected/i);
    });
  });

  it("supports pgvector similarity search (prerequisite for the PostgreSQL metadata store)", async (t) => {
    const available = await admin.query("select 1 from pg_available_extensions where name = 'vector'");
    if (available.rowCount === 0) { t.skip("pgvector is not installed on this server"); return; }
    await admin.query("create extension if not exists vector");
    await admin.query(`create table ${schema}.chunks (id int primary key, embedding vector(3))`);
    await admin.query(`insert into ${schema}.chunks values (1, '[1,0,0]'), (2, '[0,1,0]'), (3, '[0.9,0.1,0]')`);
    const { rows } = await admin.query(`select id from ${schema}.chunks order by embedding <=> '[1,0,0]' limit 2`);
    assert.deepEqual(rows.map((row) => row.id), [1, 3]);
  });
});
