import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { readSnowflakeSource } from "../../src/lib/connector-adapters.ts";
import { runGuardedQuery, type SqlTarget } from "../../src/lib/text-to-sql.ts";
import { liveEnv } from "./live-env.ts";

const { skip, env } = liveEnv("snowflake", ["VYNMESH_LIVE_SNOWFLAKE_ACCOUNT", "VYNMESH_LIVE_SNOWFLAKE_USERNAME", "VYNMESH_LIVE_SNOWFLAKE_PASSWORD", "VYNMESH_LIVE_SNOWFLAKE_WAREHOUSE"], ["VYNMESH_LIVE_SNOWFLAKE_DATABASE", "VYNMESH_LIVE_SNOWFLAKE_SCHEMA", "VYNMESH_LIVE_SNOWFLAKE_ROLE"]);

// Inline VALUES keep the test independent of any table; only a warehouse is needed.
const CUSTOMERS = "select column1 as ID, column2 as NAME, column3 as EMAIL, column4 as REGION from values (1, 'Acme', 'ops@acme.example', 'EU'), (2, 'Globex', 'it@globex.example', 'US'), (3, 'Initech', 'pm@initech.example', 'EU')";

describe("Snowflake connector (live)", { skip }, () => {
  const connection = {
    account: env.VYNMESH_LIVE_SNOWFLAKE_ACCOUNT,
    username: env.VYNMESH_LIVE_SNOWFLAKE_USERNAME,
    password: env.VYNMESH_LIVE_SNOWFLAKE_PASSWORD,
    warehouse: env.VYNMESH_LIVE_SNOWFLAKE_WAREHOUSE,
    database: env.VYNMESH_LIVE_SNOWFLAKE_DATABASE || undefined,
    schema: env.VYNMESH_LIVE_SNOWFLAKE_SCHEMA || undefined,
    role: env.VYNMESH_LIVE_SNOWFLAKE_ROLE || undefined,
  };

  it("ingests rows with stable key locators", async () => {
    const records = await readSnowflakeSource({ ...connection, query: CUSTOMERS, keyColumn: "ID" });
    assert.deepEqual(records.map((record) => record.sourceLocator), ["key/1", "key/2", "key/3"]);
    assert.match(records[1].content, /Globex/);
  });

  it("connects with the configured role", { skip: connection.role ? false : "set VYNMESH_LIVE_SNOWFLAKE_ROLE to verify role selection" }, async () => {
    const records = await readSnowflakeSource({ ...connection, query: "select current_role() as R" });
    assert.match(records[0].content, new RegExp(connection.role!, "i"));
  });

  describe("text-to-SQL", () => {
    const target: SqlTarget = { kind: "snowflake", sourceId: "sf", sourceName: "Customers", config: connection, query: CUSTOMERS, maskedColumns: ["email"] };

    it("answers aggregates", async () => {
      const result = await runGuardedQuery(target, "select REGION, count(*) as N from source group by REGION order by REGION");
      assert.deepEqual(result.rows.map((row) => [row.REGION, Number(row.N)]), [["EU", 2], ["US", 1]]);
    });

    it("keeps masked columns masked through aliases", async () => {
      const result = await runGuardedQuery(target, "select EMAIL as CONTACT from source");
      assert.equal(result.rows.length, 3);
      assert.ok(result.rows.every((row) => !String(row.CONTACT).includes("@")));
    });
  });
});
