# Testing

VynMesh has three layers of automated tests. The first two need nothing but GitHub Actions; the third needs test accounts.

| Layer | Where | What it proves | Runs on |
|---|---|---|---|
| Unit, regression, release gate | `tests/*.test.ts`, [`ci.yml`](../.github/workflows/ci.yml) | Logic, permissions, SQL guard, retrieval quality thresholds (`npm run eval`) | every push and pull request |
| Packaging and self-hosted services | [`integration.yml`](../.github/workflows/integration.yml) jobs `docker`, `helm`, `live-services` | The Docker image (amd64 and arm64) and Helm chart install, start, persist data, and pass a smoke test; the PostgreSQL and S3 connectors work against real PostgreSQL (with pgvector) and MinIO | every push and pull request, weekly |
| SaaS connectors | `integration.yml` job `live-saas` | The Snowflake and SharePoint/OneDrive connectors work against real accounts | pushes to `main`, tags, weekly, manual; skipped until secrets are added |

Run locally:

```bash
npm test                       # everything; live tests skip without their environment variables
npm run eval                   # release gate only
VYNMESH_LIVE_PG_URL=postgres://user:pass@host:5432/db node --test tests/live/postgres.live.test.ts
node scripts/smoke-test.mjs --base http://127.0.0.1:3090 --commit <build commit> --password <new owner password> --first-run
```

## What the integration jobs check

**Smoke test** (`scripts/smoke-test.mjs`, used by the Docker and Helm jobs): health and build commit, background worker running, forced password change for the seeded owner and the old password refused, session, demo sources ingested, API token create, REST list and search, MCP `tools/list`, token revoke, and security headers. Without `--first-run` it signs in with the changed password, which proves the data survived a restart.

**`docker`**: builds the image for amd64 (with the lake in MinIO) and for arm64 (emulated, local lake); checks the container runs as uid 1000 and Docker reports it healthy; checks lake objects reached the bucket; restarts and re-runs the smoke test.

**`helm`**: `helm lint`; checks the chart pins one replica, uses `Recreate`, keeps the volume on uninstall, and refuses a missing image tag or secret; installs on a kind cluster; smoke test; `helm upgrade` replaces the pod and the smoke test still signs in; `helm uninstall` leaves the data volume.

**`live-services`**: PostgreSQL full and incremental reads, read-only enforcement (a sequence cannot advance), text-to-SQL aggregates with masking that survives aliases and functions, write rejection, and pgvector similarity search. The whole unit suite runs a second time with PostgreSQL as the app database (`VYNMESH_TEST_DATABASE_URL`; each test gets its own schema), and `app-database.live.test.ts` copies a SQLite install with the migration tool and searches the copy. The amd64 Docker job runs the image on PostgreSQL. S3: prefix scoping, unsupported files skipped, object-tag permissions, and lake writes, counts, and deletes.

**`publish`** (optional): on a `v*` tag, after the checks pass, pushes a multi-arch image to `ghcr.io/<owner>/<repo>`. Enable it by setting the repository variable `PUBLISH_IMAGE` to `true`.

Live test groups skip when their variables are missing. List a group in `VYNMESH_LIVE_REQUIRE` (for example `postgres,s3`) to make missing configuration fail instead; CI does this for PostgreSQL and S3.

## Setting up the SaaS test accounts

Add the values below as **repository secrets** (Settings → Secrets and variables → Actions). Use dedicated test accounts with test data only. When they are in place, set the repository **variable** `VYNMESH_LIVE_REQUIRE` to `snowflake,microsoft` so the job fails if a secret is later removed.

### Snowflake

1. Create a trial account at snowflake.com (30 days, no card needed). Note the account identifier (`orgname-accountname`, shown under your profile → Account → View account details).
2. As `ACCOUNTADMIN`, create a small warehouse and a read-only test user:

   ```sql
   create warehouse if not exists VYNMESH_TEST_WH warehouse_size = xsmall auto_suspend = 60 auto_resume = true initially_suspended = true;
   create role if not exists VYNMESH_READER;
   grant usage on warehouse VYNMESH_TEST_WH to role VYNMESH_READER;
   create user if not exists VYNMESH_TEST password = '<strong password>' default_role = VYNMESH_READER default_warehouse = VYNMESH_TEST_WH must_change_password = false;
   grant role VYNMESH_READER to user VYNMESH_TEST;
   ```

   The tests use inline `VALUES`, so no database or table is needed. If your account enforces MFA for password users, use a service user policy that allows password sign-in for this test user.

| Secret | Value |
|---|---|
| `VYNMESH_LIVE_SNOWFLAKE_ACCOUNT` | account identifier, e.g. `myorg-myaccount` |
| `VYNMESH_LIVE_SNOWFLAKE_USERNAME` | `VYNMESH_TEST` |
| `VYNMESH_LIVE_SNOWFLAKE_PASSWORD` | the password |
| `VYNMESH_LIVE_SNOWFLAKE_WAREHOUSE` | `VYNMESH_TEST_WH` |
| `VYNMESH_LIVE_SNOWFLAKE_ROLE` | `VYNMESH_READER` (optional; checks the role is applied) |
| `VYNMESH_LIVE_SNOWFLAKE_DATABASE`, `VYNMESH_LIVE_SNOWFLAKE_SCHEMA` | optional |

### SharePoint and OneDrive (Microsoft 365)

1. Get a test tenant: the Microsoft 365 Developer Program sandbox if you qualify, or a one-month Microsoft 365 Business trial. Do not use your production tenant.
2. In a SharePoint site (for example `VynMesh Test`), upload two or three supported files (`.txt`, `.md`, `.pdf`, `.docx`, `.csv`, `.json`) to the Documents library. Share one of them with a specific user so permission sync has something to copy.
3. In the Entra admin center → App registrations → New registration (single tenant). Under API permissions add **Microsoft Graph → Application permissions → `Sites.Read.All` and `Files.Read.All`**, then **Grant admin consent**. Under Certificates & secrets create a client secret.
4. Look up the site id in Graph Explorer: `GET https://graph.microsoft.com/v1.0/sites/<tenant>.sharepoint.com:/sites/<SiteName>` and copy the `id` field (`<tenant>.sharepoint.com,<guid>,<guid>`).
5. Optional OneDrive check: `GET https://graph.microsoft.com/v1.0/users/<user@tenant>/drive` and copy the `id`. That user's OneDrive needs at least one supported file.

| Secret | Value |
|---|---|
| `VYNMESH_LIVE_MS_TENANT_ID` | Directory (tenant) id |
| `VYNMESH_LIVE_MS_CLIENT_ID` | Application (client) id |
| `VYNMESH_LIVE_MS_CLIENT_SECRET` | client secret value |
| `VYNMESH_LIVE_MS_SITE` | site id from step 4 |
| `VYNMESH_LIVE_MS_FOLDER_ID` | optional: start from this folder instead of the library root |
| `VYNMESH_LIVE_MS_ONEDRIVE_DRIVE_ID` | optional: drive id from step 5 |

Use the same site-id form when configuring SharePoint sources in the app.

### AWS S3 (optional)

MinIO already covers the S3 API in CI. To also test real AWS, run the S3 live test with an existing bucket and a key limited to that bucket (`s3:ListBucket`, `s3:GetObject`, `s3:GetObjectTagging`, `s3:PutObject`, `s3:PutObjectTagging`, `s3:DeleteObject`), leaving `VYNMESH_LIVE_S3_ENDPOINT` unset:

```bash
VYNMESH_LIVE_S3_BUCKET=... VYNMESH_LIVE_S3_REGION=eu-west-1 VYNMESH_LIVE_S3_ACCESS_KEY=... VYNMESH_LIVE_S3_SECRET_KEY=... node --test tests/live/s3.live.test.ts
```

Each run writes under a unique prefix and deletes it afterwards.
