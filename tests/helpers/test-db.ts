import { randomUUID } from "node:crypto";
import { POSTGRES_COMPAT_SQL } from "../../src/lib/sql/dialect.ts";
import { PostgresDb } from "../../src/lib/sql/postgres.ts";
import { SqliteDb } from "../../src/lib/sql/sqlite.ts";
import type { Db } from "../../src/lib/sql/types.ts";

const url = process.env.VYNMESH_TEST_DATABASE_URL;
export const testDialect = url ? "postgres" : "sqlite";

/** Empty database: in-memory SQLite, or a throwaway PostgreSQL schema when VYNMESH_TEST_DATABASE_URL is set (close() drops it). */
export async function createTestDb(): Promise<Db> {
  if (!url) return new SqliteDb(":memory:");
  const schema = `t_${randomUUID().replace(/-/g, "")}`;
  const admin = new PostgresDb({ connectionString: url, max: 1 });
  await admin.exec(`create schema ${schema}`);
  // Installed up front, in public, so parallel test files do not race to create it inside a migration.
  await admin.exec("create extension if not exists vector schema public").catch(() => undefined);
  await admin.close();
  // public stays on the path so the pgvector type is visible.
  const db = new PostgresDb({ connectionString: url, max: 4, allowExitOnIdle: true, options: `-c search_path=${schema},public` });
  await db.exec(POSTGRES_COMPAT_SQL);
  const close = db.close.bind(db);
  db.close = async () => {
    await close();
    const cleanup = new PostgresDb({ connectionString: url, max: 1 });
    try { await cleanup.exec(`drop schema if exists ${schema} cascade`); } finally { await cleanup.close(); }
  };
  return db;
}
