import { addColumn, execDdl } from "./sql/dialect.ts";
import type { Db } from "./sql/types.ts";

export const SCHEMA_SQL = `
create table if not exists workspaces (
  id text primary key,
  name text not null,
  created_at text not null default (datetime('now'))
);
create table if not exists users (
  id text primary key,
  email text not null unique,
  display_name text not null,
  password_hash text,
  must_change_password integer not null default 0 check (must_change_password in (0, 1))
);
create table if not exists workspace_memberships (
  workspace_id text not null references workspaces(id),
  user_id text not null references users(id),
  role text not null check (role in ('owner','admin','analyst','viewer')),
  is_blocked integer not null default 0 check (is_blocked in (0,1)),
  primary key (workspace_id, user_id)
);
create table if not exists password_change_tokens (
  token_hash text primary key,
  user_id text not null references users(id) on delete cascade,
  workspace_id text not null references workspaces(id) on delete cascade,
  expires_at integer not null
);
create table if not exists sources (
  id text primary key,
  workspace_id text not null references workspaces(id),
  name text not null,
  kind text not null,
  locator text not null,
  secret_config text,
  status text not null default 'registered' check (status in ('registered','connected','attention')),
  last_sync text,
  created_at text not null default (datetime('now')),
  unique (workspace_id, name)
);
create table if not exists catalog_records (
  id text primary key,
  workspace_id text not null,
  source_id text not null references sources(id),
  source_name text not null,
  domain text not null check (domain in ('structured','semi-structured','unstructured')),
  title text not null,
  content text not null,
  redacted_content text not null default '',
  fields text not null default '[]',
  raw_locator text not null,
  curated_locator text not null,
  schema_version text,
  entity_keys text not null default '{}',
  lineage text not null default '{}',
  classification text not null default 'internal',
  created_at text not null default (datetime('now')),
  updated_at text not null default (datetime('now'))
);
create virtual table if not exists catalog_fts using fts5(id unindexed, title, content, fields);
create table if not exists investigations (
  id text primary key,
  workspace_id text not null,
  user_id text not null,
  question text not null,
  status text not null default 'complete',
  confidence real not null default 0,
  answer text,
  model text,
  created_at text not null default (datetime('now'))
);
create table if not exists investigation_evidence (
  investigation_id text not null references investigations(id),
  record_id text not null references catalog_records(id),
  relevance real not null,
  excerpt text not null,
  citation text not null,
  primary key (investigation_id, record_id)
);
create table if not exists audit_events (
  id integer primary key autoincrement,
  workspace_id text not null,
  user_id text,
  action text not null,
  resource_type text not null,
  resource_id text,
  details text not null default '{}',
  created_at text not null default (datetime('now'))
);
create table if not exists dead_letters (
  id integer primary key autoincrement,
  workspace_id text not null,
  source_id text not null,
  error text not null,
  attempt integer not null,
  created_at text not null default (datetime('now'))
);
create table if not exists workspace_settings (
  workspace_id text primary key references workspaces(id) on delete cascade,
  ai_provider text not null default 'openai-compatible',
  ai_endpoint text not null default '',
  ai_model text not null default 'default',
  ai_secret text,
  retention_days integer not null default 365,
  updated_at text not null default (datetime('now'))
);
`;

/** Sync jobs, chunk index and change-tracking columns added for the platform/RAG layer. */
export const PLATFORM_SCHEMA_SQL = `
create table if not exists sync_jobs (
  id integer primary key autoincrement,
  workspace_id text not null,
  source_id text,
  kind text not null check (kind in ('sync','embed')),
  status text not null default 'queued' check (status in ('queued','running','succeeded','failed')),
  attempts integer not null default 0,
  requested_by text,
  result text,
  error text,
  created_at text not null default (datetime('now')),
  started_at text,
  finished_at text
);
create index if not exists sync_jobs_status on sync_jobs (status, created_at);
create index if not exists sync_jobs_source on sync_jobs (source_id, created_at);
create table if not exists record_chunks (
  id text primary key,
  workspace_id text not null,
  record_id text not null references catalog_records(id) on delete cascade,
  source_id text not null,
  ordinal integer not null,
  location text not null,
  text text not null,
  embedding blob,
  embedding_model text,
  created_at text not null default (datetime('now'))
);
create index if not exists record_chunks_record on record_chunks (record_id);
create index if not exists record_chunks_pending on record_chunks (workspace_id, embedding_model);
create virtual table if not exists chunk_fts using fts5(id unindexed, record_id unindexed, text, tokenize = 'porter unicode61');
`;

export type Migration = { version: number; name: string; up(database: Db): Promise<void> };

export const MIGRATIONS: Migration[] = [
  {
    version: 1, name: "platform-rag", async up(database) {
      await execDdl(database, PLATFORM_SCHEMA_SQL);
      await addColumn(database, "catalog_records", "content_hash", "text");
      await addColumn(database, "catalog_records", "removed_at", "text");
      await addColumn(database, "sources", "sync_interval_minutes", "integer not null default 0");
      await addColumn(database, "sources", "sync_cursor", "text");
      await addColumn(database, "sources", "last_error", "text");
      await addColumn(database, "sources", "deleted_at", "text");
      await addColumn(database, "workspace_settings", "ai_embedding_model", "text not null default ''");
      await addColumn(database, "investigations", "details", "text not null default '{}'");
    },
  },
  {
    version: 2, name: "governance", async up(database) {
      await addColumn(database, "sources", "access_role", "text not null default 'viewer'");
      await addColumn(database, "sources", "masked_columns", "text not null default '[]'");
      await execDdl(database, "create index if not exists audit_events_workspace_time on audit_events (workspace_id, created_at)");
    },
  },
  {
    version: 3, name: "catalog-unmask-acl", async up(database) {
      await addColumn(database, "sources", "description", "text not null default ''");
      await addColumn(database, "sources", "unmask_role", "text not null default 'none'");
      await addColumn(database, "catalog_records", "masked_original", "text");
      await addColumn(database, "catalog_records", "allowed_principals", "text");
    },
  },
  {
    version: 4, name: "policies-api-collections", async up(database) {
      await addColumn(database, "sources", "owner", "text not null default ''");
      await addColumn(database, "sources", "ai_policy", "text not null default 'allow'");
      await addColumn(database, "sources", "retention_days", "integer not null default 0");
      await addColumn(database, "sources", "legal_hold", "integer not null default 0");
      await addColumn(database, "workspace_settings", "answer_retention_days", "integer not null default 0");
      await addColumn(database, "workspace_settings", "legal_hold", "integer not null default 0");
      await addColumn(database, "workspace_settings", "siem_webhook_url", "text not null default ''");
      await addColumn(database, "workspace_settings", "siem_webhook_secret", "text");
      await addColumn(database, "workspace_settings", "siem_syslog", "text not null default ''");
      await addColumn(database, "workspace_settings", "siem_cursor", "integer not null default 0");
      await addColumn(database, "workspace_settings", "siem_last_error", "text");
      await addColumn(database, "workspace_settings", "siem_last_sent_at", "text");
      await execDdl(database, `
create table if not exists ai_traces (
  id integer primary key autoincrement,
  workspace_id text not null,
  user_id text,
  investigation_id text,
  purpose text not null,
  provider text not null,
  model text not null,
  prompt_version text not null,
  evidence_ids text not null default '[]',
  masking text not null default '{}',
  status text not null,
  latency_ms integer,
  error text,
  created_at text not null default (datetime('now'))
);
create index if not exists ai_traces_investigation on ai_traces (investigation_id);
create index if not exists ai_traces_workspace_time on ai_traces (workspace_id, created_at);
create table if not exists rate_limits (key text primary key, count integer not null, reset_at integer not null);
create table if not exists collections (
  id text primary key,
  workspace_id text not null,
  name text not null,
  description text not null default '',
  created_by text,
  created_at text not null default (datetime('now')),
  unique (workspace_id, name)
);
create table if not exists collection_sources (
  collection_id text not null references collections(id) on delete cascade,
  source_id text not null,
  primary key (collection_id, source_id)
);
create table if not exists api_tokens (
  id text primary key,
  workspace_id text not null,
  user_id text not null,
  name text not null,
  token_hash text not null unique,
  prefix text not null,
  created_at text not null default (datetime('now')),
  last_used_at text,
  expires_at text,
  revoked_at text
);`);
    },
  },
  {
    // PostgreSQL only: when the pgvector extension can be installed, chunks also keep their vector in a native column
    // so similarity search runs in the database. Without pgvector (and on SQLite) search keeps using in-app cosine.
    version: 5, name: "pgvector", async up(database) {
      if (database.dialect !== "postgres") return;
      if (!(await database.get("select 1 as found from pg_available_extensions where name = 'vector'"))) return;
      await database.exec("savepoint vector_extension");
      try {
        await database.exec("create extension if not exists vector schema public");
        await database.exec("release savepoint vector_extension");
      } catch {
        await database.exec("rollback to savepoint vector_extension");
        return;
      }
      await database.exec("alter table record_chunks add column if not exists embedding_vec vector");
    },
  },
];

export async function appliedMigrations(database: Db) {
  await execDdl(database, "create table if not exists schema_migrations (version integer primary key, name text not null, applied_at text not null default (datetime('now')))");
  return new Set((await database.all<{ version: number }>("select version from schema_migrations")).map((row) => row.version));
}

/** Applies pending migrations in order, each in its own transaction. */
export async function runMigrations(database: Db, migrations: Migration[] = MIGRATIONS) {
  const applied = await appliedMigrations(database);
  const ran: number[] = [];
  for (const migration of [...migrations].sort((a, b) => a.version - b.version)) {
    if (applied.has(migration.version)) continue;
    try {
      await database.transaction(async () => {
        await migration.up(database);
        await database.run("insert into schema_migrations (version, name) values (?, ?)", [migration.version, migration.name]);
      });
      ran.push(migration.version);
    } catch (error) {
      throw new Error(`Database migration ${migration.version} (${migration.name}) failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return ran;
}

export function migratePlatformSchema(database: Db) {
  return runMigrations(database);
}
