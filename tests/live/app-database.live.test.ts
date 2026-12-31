import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { promisify } from "node:util";
import { prepareDatabase } from "../../src/lib/db.ts";
import { embedPendingChunks, hasVectorColumn } from "../../src/lib/embeddings.ts";
import { hybridSearch } from "../../src/lib/retrieval.ts";
import { PostgresDb } from "../../src/lib/sql/postgres.ts";
import { SqliteDb } from "../../src/lib/sql/sqlite.ts";
import { addSource, doc, fakeEmbed, fakeEmbedder, ingest } from "../helpers/index-db.ts";
import { liveEnv, runId } from "./live-env.ts";

const { skip, env } = liveEnv("postgres", ["VYNMESH_LIVE_PG_URL"]);
const run = promisify(execFile);

describe("App database on PostgreSQL (live)", { skip }, () => {
  it("the migration tool copies a SQLite install, and keyword and vector search work on the copy", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "vynmesh-pgmig-"));
    const file = path.join(dir, "vynmesh.db");
    const schema = `${runId.replace(/-/g, "_")}_app`;
    const target = new URL(env.VYNMESH_LIVE_PG_URL);
    target.searchParams.set("options", `-c search_path=${schema},public`);
    const admin = new PostgresDb({ connectionString: env.VYNMESH_LIVE_PG_URL, max: 1 });
    await admin.exec(`create schema ${schema}`);
    try {
      const sqlite = new SqliteDb(file);
      await prepareDatabase(sqlite);
      await sqlite.run("insert into workspaces (id, name) values ('ws', 'Test')");
      await addSource(sqlite, "policies");
      await ingest(sqlite, "policies", [doc("leave", "Annual leave: staff get 25 vacation days a year.", "Leave policy"), doc("devices", "Laptops are refreshed every three years.", "Device policy")]);
      await embedPendingChunks(sqlite, "ws", "fake-embed", fakeEmbedder);
      const expected = (await sqlite.get<{ n: number }>("select count(*) as n from record_chunks"))!.n;
      await sqlite.close();

      const fresh = new PostgresDb({ connectionString: target.toString() });
      await prepareDatabase(fresh);
      await fresh.close();
      const output = await run(process.execPath, ["scripts/migrate-sqlite-to-postgres.mjs", "--from", file, "--to", target.toString()]);
      assert.match(output.stdout, /copied \d+ tables/);
      await assert.rejects(run(process.execPath, ["scripts/migrate-sqlite-to-postgres.mjs", "--from", file, "--to", target.toString()]), /--replace/);

      const db = new PostgresDb({ connectionString: target.toString() });
      try {
        assert.equal((await db.get<{ n: number }>("select count(*) as n from record_chunks"))!.n, expected);
        assert.ok(await db.get("select 1 from users where id = 'user-admin' and password_hash is not null"));
        const keyword = await hybridSearch(db, { workspaceId: "ws", question: "annual leave days" });
        assert.equal(keyword[0]?.title, "Leave policy");
        const semantic = await hybridSearch(db, { workspaceId: "ws", question: "holiday", queryVector: fakeEmbed("holiday"), embeddingModel: "fake-embed" });
        assert.equal(semantic[0]?.title, "Leave policy");
        if (await hasVectorColumn(db)) {
          assert.equal((await db.get<{ n: number }>("select count(*) as n from record_chunks where embedding_vec is not null"))!.n, expected);
        }
        await prepareDatabase(db);
      } finally { await db.close(); }
    } finally {
      await admin.exec(`drop schema if exists ${schema} cascade`);
      await admin.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
