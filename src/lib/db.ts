import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { hashPassword } from "@/lib/passwords";
import { setRateLimitStore, sqliteRateLimitStore } from "@/lib/rate-limit";
import { AI_USAGE_SCHEMA } from "./ai-usage";
import { migrateTeamMembershipBlocks } from "./team-access";
import { seedWorkspaceOwner } from "./workspace-seed";
import { SCHEMA_SQL, migratePlatformSchema } from "./schema";

export const dataRoot = path.join(process.cwd(), "data");
const dbPath = path.join(dataRoot, "vynmesh.db");
const LEGACY_SEEDED_PASSWORD_HASH = "81a6096090bcdcb285f00dc48d7269f0:67733669fa483da3518e5a4b68da75a6e39c460facfe79a47bc052353d89f1b9d8c0970bc2f93dc457d99c1034590bc2afba842419897e1b4c94a3c1732f29b6";



let db: Database.Database | undefined;

export function getDb() {
  if (db) return db;
  mkdirSync(dataRoot, { recursive: true });
  db = new Database(dbPath);
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec(SCHEMA_SQL);
  db.exec(AI_USAGE_SCHEMA);
  migrateExistingDatabase(db);
  seedWorkspace(db);
  setRateLimitStore(sqliteRateLimitStore(db));
  return db;
}

function migrateExistingDatabase(database: Database.Database) {
  const userColumns = (database.prepare("pragma table_info(users)").all() as Array<{ name: string }>).map((column) => column.name);
  if (!userColumns.includes("password_hash")) database.exec("alter table users add column password_hash text");
  if (!userColumns.includes("must_change_password")) database.exec("alter table users add column must_change_password integer not null default 0");
  migrateTeamMembershipBlocks(database);
  const columns = (database.prepare("pragma table_info(sources)").all() as Array<{ name: string }>).map((column) => column.name);
  if (!columns.includes("secret_config")) database.exec("alter table sources add column secret_config text");
  const sourceSchema = (database.prepare("select sql from sqlite_master where type = 'table' and name = 'sources'").get() as { sql?: string } | undefined)?.sql ?? "";
  if (sourceSchema.includes("check (kind in")) {
    database.exec("alter table sources rename to sources_legacy; create table sources (id text primary key, workspace_id text not null references workspaces(id), name text not null, kind text not null, locator text not null, secret_config text, status text not null default 'registered' check (status in ('registered','connected','attention')), last_sync text, created_at text not null default (datetime('now')), unique (workspace_id, name)); insert into sources select id, workspace_id, name, kind, locator, secret_config, status, last_sync, created_at from sources_legacy; drop table sources_legacy;");
  }
  const recordColumns = (database.prepare("pragma table_info(catalog_records)").all() as Array<{ name: string }>).map((column) => column.name);
  if (!recordColumns.includes("redacted_content")) database.exec("alter table catalog_records add column redacted_content text not null default ''");
  migratePlatformSchema(database);

  database.prepare("update users set password_hash = ?, must_change_password = 1 where id = ? and password_hash = ?").run(hashPassword("changeme"), "user-admin", LEGACY_SEEDED_PASSWORD_HASH);
  database.prepare("update users set password_hash = null where id = ? and password_hash = ?").run("user-demo", LEGACY_SEEDED_PASSWORD_HASH);
}

function seedWorkspace(database: Database.Database) {
  database.prepare("insert into workspaces (id, name) values (?, ?) on conflict (id) do nothing").run("workspace-northstar", "Northstar finance");
  seedWorkspaceOwner(database);
  database.prepare("insert into users (id, email, display_name, password_hash, must_change_password) values (?, ?, ?, ?, 1) on conflict (email) do update set display_name = excluded.display_name, password_hash = coalesce(users.password_hash, excluded.password_hash), must_change_password = case when users.password_hash is null then 1 else users.must_change_password end").run("user-admin", "admin@vynmesh.local", "Admin", hashPassword("changeme"));
  database.prepare("insert into workspace_memberships (workspace_id, user_id, role) values (?, ?, ?) on conflict (workspace_id, user_id) do update set role = excluded.role").run("workspace-northstar", "user-admin", "admin");
  database.prepare("insert into workspace_settings (workspace_id) values (?) on conflict (workspace_id) do nothing").run("workspace-northstar");
}

export function withTransaction<T>(work: () => T): T {
  const database = getDb();
  database.exec("BEGIN");
  try {
    const result = work();
    database.exec("COMMIT");
    return result;
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}
