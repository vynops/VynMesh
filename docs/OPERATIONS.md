# VynMesh operations

## Client-approved updates

See [updater setup, trust, recovery and validation requirements](UPDATER.md).
Installation is disabled by default and must not be enabled before isolated
target-platform validation and client/operator approval. The updater never
installs dependencies, runs migrations or restores client data.

## Storage

VynMesh persists its catalog, workspaces, memberships, investigations, citations, and audit events in an embedded SQLite database at `data/vynmesh.db`, using `better-sqlite3` (pinned to 12.9.0: the newest release with prebuilt binaries for both Node 20 on linux-arm64 and Node 24 on Windows; 12.10+ has no linux-arm64 Node 20 binary and Ubuntu 20.04's g++ 9 cannot compile it). No external database server is required to run the application. The schema and seed rows are created on start, and schema changes run as **versioned migrations** (`MIGRATIONS` in `src/lib/schema.ts`, recorded in the `schema_migrations` table, one transaction each; a failed migration rolls back and stops startup). Back up the database before upgrading.

SQLite suits a single node. For several app instances, or a database managed separately from the app server, set `VYNMESH_DATABASE_URL=postgres://user:password@host:5432/vynmesh` and VynMesh uses PostgreSQL instead (PostgreSQL 14+). The same schema and migrations run on both. If the `vector` extension (pgvector) is available and the database user may create it, migration 5 adds `record_chunks.embedding_vec` and vector search runs inside PostgreSQL; without it, search falls back to comparing vectors in the app, as on SQLite. `VYNMESH_DATABASE_POOL` sets the connection pool size (default 10).

### Moving an existing SQLite install to PostgreSQL

The SQLite file is only read, never changed, so switching back means removing `VYNMESH_DATABASE_URL` and restarting.

1. Create an empty PostgreSQL database and user. Optionally run `create extension vector;` as an administrator.
2. Stop VynMesh. Start it once with `VYNMESH_DATABASE_URL` set so it creates the schema, then stop it again.
3. Copy the data: `node scripts/migrate-sqlite-to-postgres.mjs --from data/vynmesh.db --to "$VYNMESH_DATABASE_URL"`. It copies every table in one transaction, resets ID sequences, fills native vectors, and checks row counts per table; on any mismatch it rolls back. Use `--replace` to overwrite a target that already has sources or records.
4. Start VynMesh with `VYNMESH_DATABASE_URL` set and sign in with your existing accounts.

## Data lake

Ingested data is written to a real two-zone lake on local disk under `data/lake/`:

- `data/lake/raw/<sourceId>/<timestamp>.json`: the untouched connector output for that ingestion run.
- `data/lake/curated/<sourceId>/<recordId>.json`: the normalized record plus its lineage.

The SQLite `catalog_records` table and its `catalog_fts` full-text index are the searchable metadata layer over these files, not a replacement for them. All lake writes go through the `LakeStorage` interface (`src/lib/lake-storage.ts`). Drivers:

- `local` (default): files under `VYNMESH_LAKE_ROOT`.
- `s3`: any S3-compatible store (AWS S3, MinIO, R2, Ceph). Set `VYNMESH_LAKE_S3_BUCKET`, optionally `VYNMESH_LAKE_S3_PREFIX`, `VYNMESH_LAKE_S3_REGION`, `VYNMESH_LAKE_S3_ENDPOINT` (enables path-style addressing). Credentials come from the standard AWS chain (`AWS_ACCESS_KEY_ID`/`AWS_SECRET_ACCESS_KEY`, instance role, or IRSA). Objects use SSE-S3 encryption unless `VYNMESH_LAKE_S3_SSE=none`. Locators are `s3://bucket/key`. Uploads start during the sync and are awaited after the catalog commits; if one fails, the source is flagged with an error. Lake statistics are refreshed in the background every 5 minutes. Switching drivers does not copy existing objects.

Partitioned Parquet/Iceberg tables are still on the roadmap.

## Governance

- **Source access level** (viewer, analyst, admin, owner): the minimum workspace role that can see a source. Hidden sources are excluded from the source list, record counts, search, SQL, past investigations, and all source actions. Users cannot set a level above their own role.
- **Masked columns**: listed fields are replaced with `[masked]` during ingestion, before raw lake, curated lake, catalog, and search index writes. Changes apply on the next sync; data synced earlier stays as it was until then.
- **Revealing masked values**: each source has a "Who can reveal masked values" setting (default: nobody). Whenever masking changes a record, VynMesh keeps an AES-256-GCM encrypted copy of its pre-mask text (requires `CONNECTOR_CONFIG_KEY`; without it no copy is kept and values cannot be revealed). Users at or above that role see a **Reveal masked values** button on evidence; they must give a reason, and every reveal is audited (`Masked values revealed`). The lake, index, AI prompts, and SQL results always stay masked. Records masked before this version get an encrypted copy on their next sync.
- **Item permissions (record ACLs)**: SharePoint/OneDrive sources with `"syncPermissions": "true"` copy each file's Graph permissions (user emails, `group:<email>` for groups, `*` for organisation-wide or anonymous links). S3 sources with `"aclTagKey": "<tag>"` read allowed emails from that object tag (space-separated, because S3 tag values cannot contain commas, e.g. `alice@example.com bob@example.com`; `*` = everyone). Viewers and analysts then see only records listing their sign-in email or `*` in search, answers, record lists, past investigations, and the catalog. Admins and owners are not limited. Group membership is not expanded yet: a file shared only with a group is visible only to admins and owners. Requires `Files.Read.All`/`Sites.Read.All` application permission for Graph and `s3:GetObjectTagging` for S3.
- **Catalog** (`/catalog`, `GET/POST /api/catalog`): each readable source with record counts, fields, masked fields, and fields whose names look sensitive (email, phone, salary, account, address, ...). Admins can write a source description; it is audited and passed to text-to-SQL as business context.
- **Audit export**: `GET /api/settings/audit?format=csv|json&from=YYYY-MM-DD&to=YYYY-MM-DD` (admins and owners; also on the Audit Log tab). Each export is itself audited. CSV cells are protected against spreadsheet formula injection.
- **Policies screen** (`/policies`, admins): per-source owner, AI use, retention, and legal hold; collections; SIEM export; and the 25 most recent AI calls. Every change is audited.
- **AI use per source**: `allow` (default) or `extractive-only`. When any evidence comes from an extractive-only source, no model is called. The answer quotes the evidence directly, and no SQL is generated for that source.
- **AI call tracing**: each model call is recorded in `ai_traces` with provider, model, prompt version, evidence record ids, masking applied, latency, and status. Calls are linked to the saved answer and deleted with it by retention.
- **Retention and legal hold**: the worker applies retention hourly, and admins can also run it from the Policies screen. Answer retention deletes answers, their evidence, and their traces after N days. Record retention per source purges records that were removed from the source more than N days ago and that no remaining answer cites. A legal hold on the workspace stops all deletion; a hold on a source protects its records. Raw lake snapshots are not pruned; use storage lifecycle rules (for example S3 lifecycle) for those.
- **SIEM export**: audit events stream to an HMAC-signed HTTPS webhook and/or syslog (`udp://` or `tcp://host:port`, RFC 5424), about every 10 seconds. A delivery cursor guarantees ordered, at-least-once delivery; failures are retried and the last error is shown. See [API.md](API.md#siem-export) for signature verification.
- **API tokens and MCP**: personal tokens (Settings → API tokens) for the REST API `/api/v1` and the MCP server `/api/mcp`. Only a hash is stored, and each token acts with its user's current role. See [API.md](API.md).
- **Rate limits** are counted in the database (`rate_limits`), so they hold across restarts and across instances sharing the database.

## Text-to-SQL

For analytical questions (counts, totals, averages, top-N) with an AI model configured, VynMesh asks the model for one SQL query per relevant SQLite, PostgreSQL, or Snowflake source (at most two). The query must be a single `SELECT` over the relation `source` (the admin's configured source query), using only allow-listed functions, and is rejected if it contains comments, CTEs, system catalogs, or other statements. It runs read-only with a 200-row cap; PostgreSQL also uses `VYNMESH_SQL_TIMEOUT_MS`. Masked columns are replaced with `'[masked]'` inside the `source` relation itself, so aliases or aggregates cannot expose them; results are also PII-redacted, then cited like any other evidence, and the SQL is shown with the answer. SQLite has no statement timeout; the guard limits query shape instead. Snowflake uses `STATEMENT_TIMEOUT_IN_SECONDS` but has no read-only transaction: give the Snowflake user a role with `SELECT` only (set `role` in the source config).

## Connector boundary

Connector readers live in `src/lib/connectors.ts` (local SQLite, JSON, documents folder, PostgreSQL) and `src/lib/connector-adapters.ts` (uploaded files, S3, REST, SharePoint/OneDrive, Snowflake). Every source kind is registered in the connector SDK (`src/lib/connector-sdk.ts`), which validates required settings before reading; see [CONNECTORS.md](CONNECTORS.md). File content from every connector goes through `src/lib/document-parsers.ts` (CSV, JSON, TXT, MD, PDF, DOCX, XLSX, PPTX, HTML, EML, and with `VYNMESH_OCR=1` images: PNG, JPG, TIFF, BMP, WEBP via tesseract.js). OCR downloads language data from the tesseract.js CDN on first use unless `VYNMESH_OCR_LANG_PATH` points at a local mirror (needed for air-gapped installs); it is cached in `data/ocr-cache`. Scanned PDFs are not OCR'd yet.

Limits shared by all connectors (`src/lib/connector-limits.ts`): request timeout, SQL statement timeout, SELECT-only single-statement queries wrapped with a database-enforced row cap, page caps, 25 MB per object, folder depth 5. Errors are classified as retryable (network, 5xx, 429) or not (credentials, not found, invalid query). Local locators are validated to stay within `data/sources/`.

## Background sync worker

Syncs run as jobs in the `sync_jobs` table, not inside the API request. The worker (`src/lib/worker.ts`) starts with the Node.js server through `src/instrumentation.ts` and polls every 2 s:

- **Sync jobs** read the source, compare each record's content hash with the catalog, write only new/changed records, and soft-delete records missing from a complete read. Incremental PostgreSQL reads (`cursorColumn`) never delete.
- **Embed jobs** compute vectors for chunks that do not yet have one for the configured embedding model, in batches, re-queuing until done.
- **Schedules**: each source has an interval (Off, 15 min, hourly, 6 h, daily) set on the Data Sources page; due sources are queued automatically.
- Retryable failures are retried inside the sync; jobs left `running` by a restart are re-queued at startup; finished jobs older than 30 days are pruned.

The worker is in-process and assumes a single application instance (PM2 `instances: 1`). Running several instances against one SQLite file is not supported.

## Search index and answers

Every record is split into overlapping chunks (`record_chunks`, ~1,200 characters) built from **PII-redacted** text and indexed in `chunk_fts` (BM25). With an embedding model configured, chunks also store normalized vectors. Questions use hybrid retrieval (BM25 + cosine, reciprocal-rank fusion, term-coverage re-rank); vectors are scanned in SQLite, which is fine up to roughly 100k chunks. Answers decline when evidence is weak, invalid citations are removed, and injection-like sentences are stripped from evidence before it reaches the model. Records ingested before this version are chunked automatically on first start.

## Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `VYNMESH_DISABLE_WORKER` | unset | `1` disables the background worker (syncs then run inline in the request) |
| `VYNMESH_WORKER_TICK_MS` | `2000` | Worker poll interval |
| `VYNMESH_MAX_RECORDS_PER_SYNC` | `50000` | Per-sync record cap |
| `VYNMESH_CONNECTOR_TIMEOUT_MS` | `30000` | HTTP request timeout for connectors |
| `VYNMESH_QUERY_TIMEOUT_MS` | `60000` | SQL statement timeout |
| `VYNMESH_MIN_COSINE` | `0.3` | Minimum similarity for vector-only matches |
| `VYNMESH_DATABASE_URL` | unset | PostgreSQL connection string; unset uses SQLite at `data/vynmesh.db` |
| `VYNMESH_DATABASE_POOL` | `10` | PostgreSQL connection pool size |
| `VYNMESH_SESSION_SECRET` | generated | Session cookie signing key (32+ characters). **Set it in production.** If unset, a random key is stored in `data/.session-secret`. Changing it signs everyone out |
| `VYNMESH_SQL_TIMEOUT_MS` | `10000` | Statement timeout for text-to-SQL on PostgreSQL |
| `VYNMESH_LAKE_DRIVER` | `local` | Lake storage driver: `local` or `s3` |
| `VYNMESH_LAKE_S3_BUCKET` / `_PREFIX` / `_REGION` / `_ENDPOINT` | unset | S3 lake location (`_ENDPOINT` for MinIO/R2/Ceph) |
| `VYNMESH_LAKE_S3_SSE` | `AES256` | `none` disables server-side encryption on lake objects |
| `VYNMESH_OCR` | unset | `1` reads image files with OCR |
| `VYNMESH_OCR_LANGS` / `VYNMESH_OCR_LANG_PATH` | `eng` / CDN | OCR languages (e.g. `eng+deu`) and local language-data location |
| `OIDC_ALLOWED_DOMAINS` | unset | Comma-separated email domains allowed to sign in with SSO. **Required**: SSO refuses sign-in when unset |
| `OIDC_ALLOW_ANY_DOMAIN` | unset | `true` allows any email domain (only for single-tenant identity providers) |
| `OIDC_DEFAULT_ROLE` | `viewer` | Role for new SSO users (`viewer` or `analyst`) |
| `VYNMESH_LAKE_ROOT` | `data/lake` | Lake directory for the local driver |
| `EMBEDDING_MODEL` / `EMBEDDING_ENDPOINT` | unset | Fallback embedding model / endpoint when not set in Settings |

## Health

`GET /api/health` returns `status`, the release `commit` (HTTP 503 when the build has no verified 40-character `VYNMESH_BUILD_COMMIT`), `worker.running`/`lastTickAt`, and aggregate job counts (`queued`, `running`, `failedLastDay`, `oldestQueuedSeconds`). Alert when `oldestQueuedSeconds` keeps growing or `failedLastDay` rises.

## Installing dependencies

Use `npm ci` on the server. If a native build of `better-sqlite3` fails, run `npx prebuild-install` inside `node_modules/better-sqlite3` to fetch the prebuilt binary.

## Recovery

Back up `data/vynmesh.db` and `data/lake/` together; the catalog and the lake files it references must stay consistent. Because every catalog record stores `raw_locator`, `curated_locator`, and `lineage`, the curated zone and search index can be rebuilt by re-running ingestion against the raw zone. Never treat the catalog as the authoritative source; source systems and the raw lake zone remain authoritative.
