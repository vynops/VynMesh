<div align="center">

<img src="public/vynmesh-mark.svg" alt="VynMesh" width="72" />

# VynMesh

### Self-Hosted Data Intelligence Platform

**Connected Data · Evidence-Based Answers · Workspace Access Control**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-22%2B-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![Next.js](https://img.shields.io/badge/Next.js-16-black?logo=next.js&logoColor=white)](https://nextjs.org)
[![TypeScript](https://img.shields.io/badge/TypeScript-5-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org)
[![Tailwind CSS](https://img.shields.io/badge/Tailwind-4-38B2AC?logo=tailwind-css&logoColor=white)](https://tailwindcss.com)
[![Part of VynOps](https://img.shields.io/badge/Part_of-VynOps_Suite-6366f1)](https://vynops.com)

*Connect data. Understand operations. Act with control.*

[**Quick Start**](#quick-start) · [**Production Setup**](#production-setup) · [**Documentation**](#documentation) · [**VynOps Suite**](https://vynops.com)

</div>

---

## Overview

VynMesh brings **structured, semi-structured, and unstructured data** into one searchable workspace. Connect databases, storage, APIs, and documents; ingest records into a local catalog; then investigate questions with source evidence.

Source systems remain authoritative. VynMesh is the intelligence layer above them, not a replacement for your databases or document platforms.

The current implementation is a **single-node application** built with Next.js, embedded SQLite, and a local raw/curated data lake. It supports browser-based source management, grounded retrieval, optional model-generated answers, team administration, and audit records.

> **Deployment boundary:** Self-hosting controls where the application and its stored data run. Configuring an external AI provider sends retrieved evidence to that provider. Choose endpoints and access policies appropriate for your data.

---

## Contents

- [Features](#features)
- [Supported Sources](#supported-sources)
- [Architecture](#architecture)
- [Requirements](#requirements)
- [Quick Start](#quick-start)
- [First Login and Permissions](#first-login-and-permissions)
- [Production Setup](#production-setup)
- [Configuration](#configuration)
- [Settings and Audit Log](#settings-and-audit-log)
- [Application updates](#application-updates)
- [Using VynMesh](#using-vynmesh)
- [Storage and Backups](#storage-and-backups)
- [Development](#development)
- [Troubleshooting](#troubleshooting)
- [Current Limitations and Roadmap](#current-limitations-and-roadmap)
- [Documentation](#documentation)
- [Part of the VynOps Suite](#part-of-the-vynops-suite)
- [License](#license)

---

## Features

| Area | Available capabilities |
|---|---|
| **Dashboard** | Source and catalog counts, investigation history, and recent activity |
| **File ingestion** | Upload CSV, JSON, TXT, Markdown, PDF, Word (DOCX), Excel (XLSX), PowerPoint (PPTX), HTML, and email (EML) files individually, in folders, or inside ZIP archives |
| **External sources** | Configure connector details, test connections, ingest data, and manage sources |
| **Background sync** | Durable sync-job queue with retries, per-source schedules (15 min to daily), live job status, and incremental change detection (unchanged records are skipped, missing records are soft-deleted) |
| **Searchable catalog** | Records are chunked and indexed (BM25 full-text plus optional embeddings) with source lineage |
| **Ask AI** | Hybrid retrieval (keyword + semantic), answers with validated numbered citations, an explained confidence level, and an explicit "not enough evidence" decline instead of guessing; filter by source, type, owner, collection, and date |
| **Search** | Governed keyword + semantic search with no AI answer, using the same filters |
| **Policies** | Per-source owner, AI use (allow / extractive-only), retention, legal hold, collections, SIEM export (signed webhook / syslog), and an AI call trace |
| **API and MCP** | REST API (`/api/v1`) and an MCP server (`/api/mcp`) with personal API tokens, enforcing the same permissions as the app ([docs/API.md](docs/API.md)) |
| **Data handling** | Local raw/curated storage and PII masking for searchable content and answer evidence |
| **Team management** | Owner, admin, analyst, and viewer roles; block/unblock non-admin workspace memberships |
| **Account bootstrap** | Initial local accounts with mandatory password change before application access |
| **Workspace settings** | Separate AI provider, workspace retention, security, Audit Log, and About tabs |
| **Audit Log** | Workspace-scoped, administrator-only activity history with filtering and refresh |
| **Application updates** | Signed release verification in Settings; installation disabled by default, owner approval by default, optional operator-authorized admin approval, and an independent recovery worker |
| **Operational controls** | Persistent audit events, ingestion retries and dead-letter records, request rate limiting, and security headers |

## Supported Sources

| Source | Input / configuration | Notes |
|---|---|---|
| **Uploaded files** | CSV, JSON, TXT, Markdown, PDF, DOCX, XLSX, PPTX, HTML, EML; images with `VYNMESH_OCR=1` | Scanned PDFs are not OCR'd yet |
| **PostgreSQL** | Connection string, SELECT query, optional `keyColumn` / `cursorColumn` | Runs in a READ ONLY transaction with a statement timeout and row cap; `cursorColumn` enables incremental syncs |
| **S3-compatible storage** | Bucket, region, optional prefix/endpoint and credentials | Paginated listing; all uploaded-file formats; objects over 25 MB are skipped |
| **REST API** | URL, optional headers/method, JSON `itemsPath`, `nextUrlPath` | Follows `nextUrlPath` or `Link: rel="next"` pagination; endpoint must return JSON |
| **SharePoint / OneDrive** | Microsoft Graph access token or app credentials, plus source identifiers | Recursive folder crawl (depth 5) with paging; downloads are parsed like uploads |
| **Snowflake** | Account, username, password, query, optional warehouse/database/schema and `keyColumn` | SELECT-only with statement timeout and row cap |
| **Local SQLite / JSON / documents** | Local source locators | Foundational connector kinds; browser uploads are the simpler file workflow |

All connectors enforce request/query timeouts and a per-sync record cap (`VYNMESH_MAX_RECORDS_PER_SYNC`, default 50,000) and report actionable errors (bad credentials, not found, rate limited).

| Connector | Test status |
|---|---|
| Uploaded files, local SQLite / JSON / documents | Automated tests + local end-to-end smoke test |
| PostgreSQL, REST, S3, SharePoint / OneDrive | Automated tests against mocked services (paging, timeouts, errors); **not yet verified against live services** |
| Snowflake | Ingestion compiles and type-checks; text-to-SQL is mock-tested; **no live test yet** |

Validate credentials, permissions, data volume, and failure handling against your own service before production use.

## Architecture

```text
Files / Databases / Storage / APIs / Documents
                       |
                       v
              Connector + ingestion
                       |
              +--------+---------+
              |                  |
              v                  v
       Local data lake     Normalized catalog
       raw / curated       SQLite + full-text index
                                 |
                                 v
                       Workspace-scoped retrieval
                                 |
                       +---------+----------+
                       |                    |
                       v                    v
                Evidence results    Optional AI endpoint
                       |                    |
                       +---------+----------+
                                 v
                      Investigations + citations
```

The Next.js application serves the dashboard and API. SQLite stores users, memberships, sources, settings, catalog records, investigations, and audit events. Ingestion currently runs inside application requests rather than a separate worker service.

## Requirements

- **Node.js 22 or newer**, with npm.
- **Node.js 24 or newer for the optional release/updater tooling**; see [updater setup and limitations](docs/UPDATER.md).
- **Git** to clone the repository.
- A writable application directory and local disk for the database and ingested files.
- Network access to install dependencies and reach any configured connectors or AI endpoint.
- If native dependency installation cannot use a prebuilt binary, the platform's native build tools may be needed for `better-sqlite3`.

No separate database server, Docker installation, or AI subscription is required for the basic local workflow.

## Quick Start

```bash
git clone https://github.com/vynops/VynMesh.git
cd VynMesh
npm run setup
```

Open **http://localhost:3090**.

### What setup does

1. Checks that Node.js is version 22 or newer.
2. Creates `.env.local` and generates a connector-encryption key, or preserves an existing nonempty key.
3. Installs the locked dependencies with `npm ci`.
4. Starts the development server on `127.0.0.1:3090`.
5. On the first database-backed request, initializes the SQLite schema, workspace, and initial accounts.

**No manual `.env` editing is required for basic installation.** Setup runs in the foreground; stop it with `Ctrl+C`. External integrations still need their own credentials.

## First Login and Permissions

| Account | Email | Initial password | Role |
|---|---|---|---|
| **Mesh Owner** | `owner@vynmesh.local` | `changeme` | Owner |
| **Admin** | `admin@vynmesh.local` | `changeme` | Admin |

Each initial account must set a password of **8 to 128 characters** before receiving normal application access. Rotate **both** accounts before exposing an installation to other users. Later database initialization preserves changed passwords.

Existing installations with the legacy seeded Demo Analyst owner are migrated to Mesh Owner using the same account ID and workspace membership, with an initial password change required.

| Role | Intended access |
|---|---|
| **Owner** | Workspace administration, source management, investigations, ownership management, and default authority to approve application updates |
| **Admin** | Team/settings administration and source management; cannot assign or manage ownership. Can approve application updates only after the host operator authorizes the account |
| **Analyst** | Read workspace data and create investigations; cannot upload, sync, or administer sources, teams, or settings |
| **Viewer** | Read-only access to workspace data and existing investigations |

Admins and owners can block/unblock **analyst and viewer** memberships from **Team**. Blocking denies access to that workspace, including through existing sessions. Owner/admin targets cannot be blocked; unblock a member before promoting them to an administrative role.

An update approver must also confirm the exact release and re-enter a local password. OIDC-only accounts without a local password cannot approve. See [Application updates](#application-updates) and the [operator guide](docs/UPDATER.md).

## Production Setup

From the cloned application directory:

```bash
npm run setup:production
```

This creates or preserves `.env.production`, installs locked dependencies, builds the application, and starts the production server on **127.0.0.1:3090**. It does **not** configure HTTPS, a domain, firewall rules, a service account, or automatic restart after reboot.

### Before public access

1. Run the application as a dedicated, unprivileged user.
2. Keep the listener private while rotating both initial account passwords.
3. Configure an HTTPS reverse proxy to `127.0.0.1:3090`.
4. Configure a process manager such as PM2 or systemd.
5. Restrict host access, use least-privilege connector credentials, and test backup restoration.

Use the production build for access-controlled hosting. The development mesh API includes demo-auth behavior; never enable `VYNMESH_DEMO_AUTH=true` on a production service.

### Keep the process running with PM2

If PM2 is already installed, stop the foreground setup server with `Ctrl+C`, then run these commands **as the application user, from the application directory**:

```bash
pm2 start npm --name vynmesh -- run start -- --hostname 127.0.0.1
pm2 save
pm2 status
```

Configure PM2 startup integration separately for your operating system so the saved process returns after reboot. Do not start a second listener while the setup server is still using port 3090.

For subsequent code updates, back up persistent data, install dependencies, and complete a successful production build **before** restarting the running process.

## Configuration

| Setting | Where to configure | Required? |
|---|---|---|
| Connector-encryption key | Generated in `.env.local` or `.env.production` by setup | Automatic |
| AI endpoint, model, and API key | **Settings** in the application | Only for model-generated answers |
| External-source credentials | **Data Sources** connection details | Only for that source |
| OIDC identity-provider integration | Server environment and identity-provider registration | Optional operator setup |
| HTTPS, process supervision, backups | Host infrastructure | Required for a managed production service |

### AI answers

Without a configured endpoint and API key, Ask AI returns the most relevant cited sentences from your data (extractive answer); it does not generate an LLM answer.

Every answer is grounded: VynMesh retrieves the best passages, declines with "not enough evidence" when nothing relevant is found, removes citations that do not point at supplied evidence, strips prompt-injection sentences from evidence, and reports a confidence score.

**Semantic search (optional):** set **Embedding model** in Settings (for example `text-embedding-3-small`) when your provider exposes an OpenAI-compatible `/embeddings` endpoint. Existing content is embedded in the background. Leave it empty to use keyword (BM25) retrieval only. Anthropic has no embeddings API, and some other providers may not either; `EMBEDDING_MODEL` / `EMBEDDING_ENDPOINT` can point at a separate embeddings service.

For model-generated answers, open **Settings**, choose a provider, enter its model ID and API key, test the connection, and save. Built-in providers use their fixed provider endpoint; Custom / Self-hosted also requires an endpoint URL. The runtime sends retrieved evidence to that provider with a request to cite sources.

Built-in provider integrations use each provider's API protocol. Custom / Self-hosted endpoints must accept OpenAI-compatible chat-completions requests. Review answers and citations before acting on them.

For operator-managed configuration, `MODEL_ENDPOINT`, `MODEL_NAME`, and `MODEL_API_KEY` provide an environment fallback when no complete workspace AI configuration is saved.

### Settings and Audit Log

The **Settings** page is divided into **AI provider**, **Workspace**, **Security**, **Audit Log**, and **About** tabs. AI provider and retention changes use the page's Save button. Tabs can be linked directly, for example `/settings#audit` or `/settings#about`.

The **AI provider** tab shows workspace-scoped request and provider-reported token totals for today (UTC), all time, and the last seven UTC dates by provider and configured model. Counts include Ask AI and provider connection-test attempts, including failed attempts; local retrieval-only answers do not call a model. Missing provider usage is shown as unavailable or a partial total, not zero. Tracking begins with this feature, so earlier usage cannot be reconstructed; totals are not a billing report. Usage metadata is stored in the automatically created `ai_usage_events` SQLite table without prompts, responses, endpoints, or API keys.

The **Audit Log** tab is visible to workspace owners and admins. It shows the latest 200 events for the current workspace, newest first, and supports filtering and manual refresh. The compact table wraps long values and stacks entries on narrow screens, using one bounded scroll area. Events include sign-in/out, password changes, settings changes, team membership changes, source ingestion and management, investigations, and update checks/approvals. Existing events remain in SQLite and may not include an IP address.

IP addresses are recorded from the `X-Forwarded-For` request header when present. Only expose the application through a trusted reverse proxy that overwrites this header; direct access or an untrusted proxy can make the recorded address unreliable. The Audit Log is not tamper-proof or a substitute for exporting records to a separately controlled audit system.

### Application updates

Settings → **About** displays installed release identity and performs read-only verification against signed GitHub releases. Release packages include commit/date metadata and per-file SHA-256 hashes. Installation requires a trusted baseline, conflict-free verification, explicit per-release approval, and an independent worker. It does not install dependencies or migrations and must preserve client data, configuration, and secrets.

**Installation is disabled by default.** Owners may approve by default; admins must be authorized by the host operator with `npm run updater:approver -- grant <email-or-user-id>`. Grant/revoke requires server shell access (run from the app directory) and stores the grant in `data/vynmesh.db`; it works before the updater is configured and never enables installation. Do not configure or enable the worker before completing the isolated target-platform validation and approval described in [docs/UPDATER.md](docs/UPDATER.md).

**Deployment status (2026-12-02):** the updated application is deployed and PM2 is online. The production host is running Node.js 20.20.2, below this project's documented Node.js 22+ requirement and the updater tooling's Node.js 24+ requirement. No updater config is set, so a trusted baseline is not available and installation remains disabled. The updater health endpoint currently returns HTTP 503 because this deployment was not built with a verified 40-character release commit (`VYNMESH_BUILD_COMMIT`); do not treat it as a successful updater health check.

### Secrets

`CONNECTOR_CONFIG_KEY` must be available to the production server before saving connector or AI credentials. `npm run setup:production` creates it in `.env.production` if it is missing; for other deployment methods, configure the same variable in the server's environment. Keep the key stable: replacing or losing it can make saved credentials unreadable. Environment files and application data are excluded from Git. Back up the key securely with the data, not in source control.

`VYNMESH_SESSION_SECRET` (32+ random characters) signs session cookies. Set it in the production environment; if it is missing, VynMesh generates one in `data/.session-secret`. Changing it signs everyone out. Sessions last 8 hours.

### Governance and SQL answers

- **Access level and masked columns** are set per source in the Add/Edit source dialog. A source is visible only to users whose role is at or above its access level (Everyone, Analysts, Admins, Owners). Masked columns are replaced with `[masked]` at ingestion, so they never reach the lake, search index, or AI model.
- **Ask filters**: limit a question to one source and/or recently updated records.
- **Text-to-SQL**: with an AI model configured, analytical questions ("how many", "total", "average", "top 5") on SQLite and PostgreSQL sources run a guarded, read-only `SELECT` and cite the result; the query is shown under the answer.
- **Conflicts**: when two sources disagree about the same record id, the answer shows a warning.
- **Audit export**: the Audit Log tab exports CSV or JSON for a date range.

See [docs/OPERATIONS.md](docs/OPERATIONS.md) for details and limits.

## Using VynMesh

1. **Sign in and change the initial password.**
2. Open **Data Sources** and upload supported files, or connect an external source.
3. Test an external connection, save it, and ingest/sync its records.
4. Open **Dashboard** to review collected data and activity.
5. Open **Ask AI**, ask a question, and inspect the returned source evidence.
6. Use **Team** for membership and access controls, and **Settings** for AI configuration.

| Route | Screen |
|---|---|
| `/` | Dashboard |
| `/sources` | Data Sources |
| `/ask` | Ask AI |
| `/team` | Team administration |
| `/settings` | Workspace settings |
| `/settings#audit` | Settings → Audit Log |
| `/settings#about` | Settings → About |
| `/login` | Sign in |
| `/change-password` | Initial password rotation |

## Storage and Backups

| Location | Contents |
|---|---|
| `data/vynmesh.db` | SQLite application database |
| `data/sources/` | Local source files and uploaded content |
| `data/lake/raw/` | Connector output from ingestion runs |
| `data/lake/curated/` | Normalized records and lineage |
| `.env.local` / `.env.production` | Local configuration, including the encryption key |

Back up the **entire `data/` directory and the applicable environment file** securely. Stop writes for a consistent filesystem backup, or use a SQLite-aware backup procedure coordinated with lake/source files. Test restoration on a separate instance.

PII masking for catalog/search evidence does not remove sensitive values from raw source files or the raw lake. Apply filesystem permissions, backup encryption, retention procedures, and access controls to those copies.

## Development

| Command | Purpose |
|---|---|
| `npm run setup` | Prepare configuration, install dependencies, and start local development |
| `npm run dev` | Start development using existing configuration/dependencies |
| `npm run setup:production` | Prepare configuration, install, build, and start a private production listener |
| `npm run build` | Create the production build |
| `npm run start` | Start an already-built application on port 3090 |
| `npm test` | Run the Node.js test suite |
| `npm run lint` | Run ESLint |
| `npm run release:package` | Create a signed release package; see [publisher setup](docs/UPDATER.md) |
| `npm run updater:baseline -- <package> --trust-installed-release` | Provision an initial trusted baseline while installation is disabled |
| `npm run updater:worker` | Run the independent installer worker; requires Node.js 24+, operator setup, and approval |
| `npm run updater:approver -- list` | List owners and operator-authorized update admins |
| `npm run updater:approver -- grant <email-or-user-id>` | Authorize an unblocked workspace admin to approve updates (host operator only) |
| `npm run updater:approver -- revoke <email-or-user-id>` | Revoke an admin's update-approval authorization |

### Project structure

```text
src/app/       Dashboard, feature screens, and API routes
src/lib/       Authentication, connectors, ingestion, catalog, and AI logic
scripts/       Setup, release packaging, and updater/operator tools
tests/         Focused regression tests
docs/          Architecture and operational reference
public/        Static assets and branding
data/          Runtime storage (not committed)
```

## Troubleshooting

| Symptom | Check / action |
|---|---|
| Setup rejects the Node.js version | Install Node.js 22+ and rerun setup |
| Dependency installation fails | Read the npm error; check network access and native build-tool requirements |
| Port 3090 is already in use | Stop the known conflicting listener; do not start development and production servers on the same port |
| Password-change screen appears | Complete the required 8-128 character password change for that account |
| Workspace access denied | Sign in again; confirm membership, block state, and required password rotation |
| Team list is unavailable | Check authentication and owner/admin permissions; a failed request is not an empty workspace |
| Connector test or sync fails | Check credentials, network reachability, query permissions, and source configuration |
| Ask AI returns only a retrieval summary | Configure an endpoint and API key in Settings for model-generated answers |
| AI provider rejects a request | Confirm the full chat-completions URL, model ID, key, and OpenAI-compatible protocol |
| Stored secrets cannot be decrypted | Restore the original encryption key from the secured configuration backup |
| Updater reports unknown release or HTTP 503 health | Check the pinned baseline and `VYNMESH_BUILD_COMMIT`; use a verified full release commit, never a placeholder or guessed SHA |

## Current Limitations and Roadmap

**Implemented:** Single-node background sync jobs with schedules and incremental change detection, hardened connectors, rich document parsing, chunked hybrid retrieval with grounded/cited answers, guarded text-to-SQL for SQLite/PostgreSQL sources, per-source access levels and column masking, conflict warnings, audit export, signed session cookies, versioned migrations, a pluggable lake storage interface (local driver), local storage, evidence-backed investigations, optional model calls, workspace role checks, team blocking, initial-password rotation, workspace audit history, and signed release verification with disabled-by-default installation.

**Not a completed enterprise platform:** The updater has not passed isolated Ubuntu/PM2 installation, failure, and rollback acceptance testing; production update installation is therefore not configured or enabled. Distributed workers (the sync worker is in-process and single-node), a multi-node database, an approximate-nearest-neighbour vector index (vectors are scanned in SQLite, suitable for roughly 100k chunks), group expansion for synced item permissions, OCR for scanned PDFs, PostgreSQL/pgvector storage, Iceberg/Parquet lakehouse storage, live-tested S3/SharePoint/Snowflake connectors, a penetration test, and independently certified compliance remain outside the current baseline. See [docs/ACTION_PLAN.md](docs/ACTION_PLAN.md) for status by phase.

The product roadmap follows five phases:

1. **Collect** - connect structured, semi-structured, and unstructured sources.
2. **Unify** - develop schema, entity, relationship, and lineage mapping.
3. **Store** - evolve local representations into governed, open-format storage.
4. **Understand** - expand permission-aware retrieval and explainable analysis.
5. **Answer** - provide actionable intelligence with evidence and human oversight.

Architecture goals are not claims that every phase is complete. Validate connector contracts, retrieval quality, tenant boundaries, recovery, and security requirements before approving a production workload.

## Documentation

- [Architecture and phase acceptance criteria](docs/ARCHITECTURE.md)
- [Operational background and recovery model](docs/OPERATIONS.md)
- [REST API, MCP server, and SIEM export](docs/API.md)
- [Writing a connector](docs/CONNECTORS.md)
- [Testing: CI, packaging checks, and live connector tests](docs/TESTING.md)
- [Production readiness and remaining infrastructure requirements](docs/PRODUCTION_READINESS.md)

The architecture document includes target-state design; operational notes describe the foundational implementation. Use the current setup commands and runtime details above for installation.

## Part of the VynOps Suite

| Product | Purpose | Repo |
|---|---|---|
| **VynOps** | Kubernetes operations platform | [vynops/VynOps](https://github.com/vynops/VynOps) |
| **VynAI** | Ollama fleet manager and AI gateway | [vynops/VynAI](https://github.com/vynops/VynAI) |
| **VynCost** | Cloud cost visibility | [vynops/VynCost](https://github.com/vynops/VynCost) |
| **VynDB** | Database operations | [vynops/VynDB](https://github.com/vynops/VynDB) |
| **VynDC** | Data center management | [vynops/VynDC](https://github.com/vynops/VynDC) |
| **VynCICD** | CI/CD pipeline management | [vynops/VynCICD](https://github.com/vynops/VynCICD) |
| **VynMesh** | Data intelligence platform | [vynops/VynMesh](https://github.com/vynops/VynMesh) |
| **VynSAP** | SAP ERP management | [vynops/VynSAP](https://github.com/vynops/VynSAP) |

---

## License

MIT - see [LICENSE](LICENSE).
