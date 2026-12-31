import { mkdirSync } from "node:fs";
import path from "node:path";
import { hashPassword } from "./passwords.ts";
import { setRateLimitStore, sqlRateLimitStore } from "./rate-limit.ts";
import { AI_USAGE_SCHEMA } from "./ai-usage.ts";
import { migrateTeamMembershipBlocks } from "./team-access.ts";
import { seedWorkspaceOwner } from "./workspace-seed.ts";
import { SCHEMA_SQL, migratePlatformSchema } from "./schema.ts";
import { POSTGRES_COMPAT_SQL, addColumn, execDdl } from "./sql/dialect.ts";
import { PostgresDb } from "./sql/postgres.ts";
import { SqliteDb } from "./sql/sqlite.ts";
import type { Db } from "./sql/types.ts";

export type { Db } from "./sql/types.ts";
export const dataRoot = path.join(process.cwd(), "data");
const dbPath = path.join(dataRoot, "vynmesh.db");
const LEGACY_SEEDED_PASSWORD_HASH = "81a6096090bcdcb285f00dc48d7269f0:67733669fa483da3518e5a4b68da75a6e39c460facfe79a47bc052353d89f1b9d8c0970bc2f93dc457d99c1034590bc2afba842419897e1b4c94a3c1732f29b6";

let ready: Promise<Db> | undefined;

/** The app database: PostgreSQL when VYNMESH_DATABASE_URL is set, otherwise the SQLite file under data/. */
export function getDb(): Promise<Db> {
  if (!ready) {
    ready = openAppDatabase().catch((error) => { ready = undefined; throw error; });
  }
  return ready;
}

export function databaseKind() {
  return process.env.VYNMESH_DATABASE_URL ? "postgres" : "sqlite";
}

async function openAppDatabase() {
  const url = process.env.VYNMESH_DATABASE_URL;
  let db: Db;
  if (url) {
    db = new PostgresDb({ connectionString: url });
  } else {
    mkdirSync(dataRoot, { recursive: true });
    db = new SqliteDb(dbPath);
  }
  await prepareDatabase(db);
  setRateLimitStore(sqlRateLimitStore(db));
  return db;
}

/** Creates or upgrades the schema and seeds the default workspace. Safe to run on every start and on any number of instances. */
export async function prepareDatabase(db: Db) {
  if (db.dialect === "postgres") {
    // Optional: `create extension` needs privileges some managed databases withhold; vector search then runs in the app.
    await db.exec("create extension if not exists vector schema public").catch(() => undefined);
  }
  const setup = async () => {
    if (db.dialect === "postgres") await db.exec(POSTGRES_COMPAT_SQL);
    await execDdl(db, SCHEMA_SQL);
    await execDdl(db, AI_USAGE_SCHEMA);
    await migrateExistingDatabase(db);
    await seedWorkspace(db);
  };
  // Serialises schema setup when several instances start together.
  if (db.dialect === "postgres") await db.transaction(async () => { await db.exec("select pg_advisory_xact_lock(7316402)"); await setup(); });
  else await setup();
}

async function migrateExistingDatabase(db: Db) {
  await addColumn(db, "users", "password_hash", "text");
  await addColumn(db, "users", "must_change_password", "integer not null default 0");
  await migrateTeamMembershipBlocks(db);
  await addColumn(db, "sources", "secret_config", "text");
  if (db.dialect === "sqlite") {
    const sourceSchema = (await db.get<{ sql?: string }>("select sql from sqlite_master where type = 'table' and name = 'sources'"))?.sql ?? "";
    if (sourceSchema.includes("check (kind in")) {
      await db.exec("alter table sources rename to sources_legacy; create table sources (id text primary key, workspace_id text not null references workspaces(id), name text not null, kind text not null, locator text not null, secret_config text, status text not null default 'registered' check (status in ('registered','connected','attention')), last_sync text, created_at text not null default (datetime('now')), unique (workspace_id, name)); insert into sources select id, workspace_id, name, kind, locator, secret_config, status, last_sync, created_at from sources_legacy; drop table sources_legacy;");
    }
  }
  await addColumn(db, "catalog_records", "redacted_content", "text not null default ''");
  await migratePlatformSchema(db);

  await db.run("update users set password_hash = ?, must_change_password = 1 where id = ? and password_hash = ?", [hashPassword("changeme"), "user-admin", LEGACY_SEEDED_PASSWORD_HASH]);
  await db.run("update users set password_hash = null where id = ? and password_hash = ?", ["user-demo", LEGACY_SEEDED_PASSWORD_HASH]);
}

async function seedWorkspace(db: Db) {
  await db.run("insert into workspaces (id, name) values (?, ?) on conflict (id) do nothing", ["workspace-northstar", "Northstar finance"]);
  await seedWorkspaceOwner(db);
  await db.run("insert into users (id, email, display_name, password_hash, must_change_password) values (?, ?, ?, ?, 1) on conflict (email) do update set display_name = excluded.display_name, password_hash = coalesce(users.password_hash, excluded.password_hash), must_change_password = case when users.password_hash is null then 1 else users.must_change_password end", ["user-admin", "admin@vynmesh.local", "Admin", hashPassword("changeme")]);
  await db.run("insert into workspace_memberships (workspace_id, user_id, role) values (?, ?, ?) on conflict (workspace_id, user_id) do update set role = excluded.role", ["workspace-northstar", "user-admin", "admin"]);
  await db.run("insert into workspace_settings (workspace_id) values (?) on conflict (workspace_id) do nothing", ["workspace-northstar"]);
}

export async function withTransaction<T>(work: (db: Db) => Promise<T>): Promise<T> {
  const db = await getDb();
  return db.transaction(() => work(db));
}
