# VynMesh end-to-end action plan

## Product direction

VynMesh is a **self-hosted, governed AI data layer**. It connects business databases, warehouses, documents, SaaS apps, and APIs, then provides cited answers that respect user permissions, mask sensitive data, and trace every answer back to its source.

> **Ask questions across databases and documents, with cited answers, masked sensitive data, and full lineage, all inside your own infrastructure.**

The platform stays broad. Use cases such as Ask AI, Search, Reports, Customer 360, Investigations, and Agents are **apps built on top of it**, not separate products.

```text
┌──────────────────────────────────────────────────────────────┐
│ 5. Apps          Ask AI · Search · Reports · Customer 360 ·  │
│                  Investigations · Agents · API · MCP · Bots  │
├──────────────────────────────────────────────────────────────┤
│ 4. Intelligence  RAG · text-to-SQL · combined SQL + document │
│                  answers · citations · confidence · evals    │
├──────────────────────────────────────────────────────────────┤
│ 3. Governance    Permissions · masking · lineage · retention │
│                  · audit · AI-model routing                  │
├──────────────────────────────────────────────────────────────┤
│ 2. Knowledge     Catalog · structure discovery · chunks ·    │
│                  embeddings · keyword + AI search · entities │
├──────────────────────────────────────────────────────────────┤
│ 1. Connect       Databases · warehouses · files · SaaS ·     │
│                  APIs · events · background sync             │
└──────────────────────────────────────────────────────────────┘
```

### What sets VynMesh apart

| Capability | Typical RAG / company-search tools | VynMesh |
|---|---|---|
| Document and app search | Strong | Good enough |
| Database SQL plus documents in one answer | Limited | Core feature |
| Masking sensitive data before search and AI | Add-on or custom code | Built in |
| Lineage to the exact record or document section | Limited | Core feature |
| AI-model routing by data sensitivity | Basic | Core feature |
| Self-hosted, including offline installs | Varies | Yes |

### What VynMesh will not try to be

- A data warehouse or lakehouse that replaces Snowflake or Databricks
- A business-intelligence dashboard tool
- A system that makes automated decisions without human approval
- A product that claims certifications such as SOC 2 or ISO 27001 before they are issued

## How to read this plan

- **IDs** use the format `<phase>-<number>` so items can be copied into Jira, GitHub Issues, or Linear.
- **Phases** run mostly in order. Items within a phase can run in parallel unless a dependency is listed.
- **Done when** is the acceptance test. An item is not done until that condition is verified.
- **Owner** is a role, not a person. Assign names during planning.

| Phase | Goal | Indicative duration | Result |
|---|---|---|---|
| 0 | Set up, validate, and decide | 2 weeks, in parallel with A | Test environment, market feedback, key decisions |
| A | Trusted data connections | 4–6 weeks | Tested connectors, PostgreSQL, background sync |
| B | Reliable RAG | 6–8 weeks | Document parsing, combined search, citations |
| C | SQL plus document intelligence | 6–8 weeks | Text-to-SQL, combined answers, catalog, evaluations |
| D | Governed AI layer | 6–8 weeks | Source permissions, role-based masking, model routing, audit export |
| E | Market-ready version 1.0 | 8–10 weeks | SSO, deployment, security testing, documentation, pricing |
| F | Growth | Ongoing | Apps, API, MCP, bots, more connectors |

Durations assume a small team (2–3 engineers, 1 product/design person, and part-time security and operations support). Re-estimate after Phase A.

---

## Progress (2026-12-30)

Scope of this implementation round: Phase A hardening and Phase B RAG **on the existing SQLite database** (no PostgreSQL or new infrastructure). 68 automated tests pass (31 existing + 37 new), plus a local end-to-end smoke test.

| Status | Items |
|---|---|
| **Done** | A-10 (status matrix in README), A-15 (durable job queue + in-process worker, job status in UI), A-16 (per-source schedules), A-17 (content-hash change detection for all connectors; PostgreSQL `cursorColumn` incremental reads), A-21 (job status, last error, schedule on the Data Sources screen), B-1 (PDF, DOCX, XLSX, PPTX, HTML, EML with page/sheet/slide/section locations), B-3 (chunking with source locations), B-6 (BM25 + vector hybrid with rank fusion), B-9 (numbered, validated citations), B-11 (evidence sanitising + untrusted-evidence system prompt), B-12 (fixture eval set runs in `npm test`) |
| **Partly done** | A-4, A-6, A-7, A-8, A-9 (mock-tested: read-only transaction, timeouts, row caps, paging, error classification; live-service tests still needed), A-20 (health endpoint reports worker and queue state; no metrics dashboard), B-4/B-5 (embeddings stored in SQLite via any OpenAI-compatible `/embeddings` endpoint; pgvector waits for A-12), B-7 (term-coverage re-rank; no cross-encoder), B-8 (source filter in the API; no UI or date/owner filters), B-10 ("not enough evidence" decline; no conflict detection), 0-7 (23 labelled questions + 3 decline cases; target is 100+) |
| **Not started (needs infrastructure, accounts, or people)** | Phase 0 interviews/partners/pricing, A-1 to A-3 (Docker, MinIO, Snowflake and Microsoft 365 test tenants), A-5 (Snowflake tests), A-12 to A-14 (PostgreSQL, versioned migrations, storage interface), A-18 (connector SDK), A-19 (shared rate-limit store), B-2 (OCR), and Phases C to F |

**Found during this round:** the session cookie (`vynmesh_session`) was an unsigned `userId:workspaceId` value. **Fixed in round 2** (below).

### Round 2 (2026-12-30)

80 automated tests pass (68 + 12 new). Typecheck, lint, production build, and a live smoke test (signed/forged/legacy cookies, text-to-SQL on `orders-prod`, audit CSV, role hiding, role-escalation guard) pass.

| Status | Items |
|---|---|
| **Done** | Session security: HMAC-signed, expiring session cookie (`VYNMESH_SESSION_SECRET`); legacy cookies rejected. C-5/C-6 for SQLite and PostgreSQL sources: model-written SQL with a strict SELECT-only guard (single statement, `source` relation only, function allowlist, no comments/CTEs/system catalogs), read-only execution with row cap and Postgres statement timeout; the SQL and row count are shown with the answer. C-8: SQL results (masked, PII-redacted) are cited alongside document evidence in one answer. Column masking per source, applied at ingestion before the lake, catalog, index, and AI prompts. Source access levels (viewer/analyst/admin/owner) enforced on listing, retrieval, SQL, investigations, and every source action; users cannot set a level above their own role. Audit export (CSV/JSON, date range, admins only, export itself audited). B-8 source and date filters in the Ask screen. B-10 conflict detection (same record id, different values) shown as warnings. A-13 versioned migrations (`schema_migrations`, one transaction each). A-14 storage interface (`LakeStorage`, local driver) |
| **Partly done** | C-1 (columns and sample rows introspected at question time; no catalog screen), C-7 (keyword-based routing of analytical questions to SQL; not measured on an eval set), D-2 (per-source access applied to search, answers, SQL, and history; not per document), D-3 (masking covers lake, index, prompts, and SQL results; not role-based), D-11 (file export only; no syslog/webhook) |
| **Still not started** | PostgreSQL + pgvector (A-12, B-4/B-5), S3 lake driver, OCR (B-2), C-2 to C-4, C-9 to C-11, Snowflake text-to-SQL, D-1 (ACL sync from sources), D-4 to D-10, SSO hardening/SCIM, Docker/Helm, penetration test, and Phase F |

### Round 3 (2026-12-31)

89 automated tests pass. Typecheck, lint, production build, and a live smoke test (catalog API and page, source description, masking + audited reveal on `orders-prod`) pass. A code-level security review of the new work found 3 issues (SSO user-id collision, SQL alias bypass of masking, SSO open to any domain by default); all are fixed and covered by tests or fail-closed config.

| Status | Items |
|---|---|
| **Done** | Snowflake text-to-SQL (statement timeout, guarded SQL, mock-tested). SSO hardening: ID-token signature/iss/aud/azp/exp/nbf/nonce checks, discovery issuer match, fetch timeouts, verified email required, domain allowlist required (`OIDC_ALLOWED_DOMAINS`), user ids from a hash of issuer + subject, new SSO users default to viewer. D-3 role-based unmasking: encrypted pre-mask originals, per-source reveal role, reason required, every reveal audited; masking now applied inside the SQL `source` relation. C-1 Catalog screen (`/catalog`): fields, masked and likely-sensitive fields, counts, item-permission counts, admin-editable descriptions used as SQL context. A-14 S3 lake driver (`VYNMESH_LAKE_DRIVER=s3`, S3-compatible, SSE, flush after commit). Migration v3. Dockerfile, docker-compose, and Helm chart (see [CONTAINERS.md](CONTAINERS.md)) |
| **Partly done** | D-1 ACL sync: SharePoint/OneDrive item permissions and an S3 tag-based ACL are copied onto records and enforced for viewers/analysts; groups are not expanded and nothing is live-tested. B-2 OCR: images via tesseract.js behind `VYNMESH_OCR=1`; scanned PDFs not covered. Docker/Helm: files written and YAML-checked, but no image has been built and the chart has not been rendered or installed |
| **Not done** | PostgreSQL + pgvector (A-12, B-4/B-5): the data layer uses synchronous better-sqlite3 throughout; moving it is a dedicated project that needs a Postgres test environment. Penetration test: needs an independent tester against a deployed instance; only a code review was done. Phase F. Live tests of S3, SharePoint/OneDrive, Snowflake, and the S3 lake |

### Round 4 (2026-12-31)

100 automated tests pass (89 + 11 new, including the release gate). Typecheck, lint, production build, and a live smoke test pass. The smoke test covered REST v1 and MCP with a Bearer token, 401 without a token, 403 for a foreign Origin, 202 for MCP notifications, and confirmed that tokens are refused on admin UI routes. Migration v4.

| Status | Items |
|---|---|
| **Done** | **C-9:** each answer shows a confidence level with a "Why this confidence?" breakdown of four factors (coverage, citations, source agreement, freshness). **C-11:** release gate (`npm run eval`; thresholds in `tests/fixtures/eval-thresholds.json`) covering retrieval recall@3 (keyword, hybrid, semantic), decline accuracy, SQL-guard accuracy, and routing accuracy; `EVAL_REPORT` writes a JSON report; new CI workflow `.github/workflows/ci.yml`; `npm test` (run by the release workflow) includes the gate. **D-8:** every AI call is traced with provider, model, prompt version, evidence ids, masking applied, latency, and status, and linked to the saved answer; the last 25 calls appear on the Policies screen. **D-9:** answer retention in days, record retention per source (purges soft-removed records that no answer cites), and legal hold per workspace and per source; runs hourly in the worker or on demand, and is audited. **D-10:** Policies screen (`/policies`, admins): owner, AI use per source (`allow` / `extractive-only`, which means the model never sees that source's text and no SQL is generated), retention, legal hold, collections, SIEM, and recent AI calls. **D-11:** audit events stream to an HMAC-signed webhook and/or syslog (RFC 5424 over UDP/TCP) with a delivery cursor, so failures retry without loss. **A-19:** the rate limiter uses the shared database, so every instance enforces one limit. **A-18:** connector SDK (`src/lib/connector-sdk.ts`) with a registry, declared settings, and validation; all 10 built-in kinds use it. **B-8:** type, owner, and collection filters in Ask, Search, REST, and MCP. **F-2:** Search screen (`/search`): governed hybrid search with no AI answer. **F-3:** collections (named source sets, managed by admins, filtered by what each user can see). **F-7:** REST API v1 with personal API tokens (stored hashed, follow the user's current role, can expire and be revoked); see [API.md](API.md). **F-8:** MCP server at `/api/mcp` (Streamable HTTP, tools `search`, `list_sources`, `get_catalog`, and `ask` for analysts and above) |
| **Notes** | Retention does not prune raw lake snapshots; use storage lifecycle rules for those. MCP uses JSON responses only (no SSE streaming) and API tokens only (no OAuth). Rate limiting still falls back to per-process memory if the database is unavailable |

### Round 5: infrastructure verification (2026-12-31)

| Status | Items |
|---|---|
| **Done (runs in CI)** | **A-1/A-2:** `.github/workflows/integration.yml`. The Docker image is built and smoke-tested on amd64 (lake in MinIO) and arm64; the Helm chart is linted, installed on kind, upgraded, and uninstalled with the data volume kept; PostgreSQL (with pgvector) and MinIO live tests (**A-4**, **A-6**). `scripts/smoke-test.mjs` checks a running install end to end and passed locally against a fresh install and after a restart. **A-5/A-7:** Snowflake and SharePoint/OneDrive live tests, which run once the test-account secrets are added (see [TESTING.md](TESTING.md)). Optional multi-arch image publishing to GHCR on tags. Fix: Snowflake ingestion now applies the configured role |
| **Waiting on you** | Push from the server so the workflows run; create the Snowflake trial and Microsoft 365 test tenant and add the secrets listed in TESTING.md |
| **Next (decide after CI is green)** | A-12/B-4: PostgreSQL + pgvector as the app's own database |

### Round 6: PostgreSQL as the app database (2027-01-01)

| Status | Items |
|---|---|
| **Done** | **A-12:** the data layer is async and runs on SQLite or PostgreSQL (`src/lib/sql/`), chosen by `VYNMESH_DATABASE_URL`. One schema and one set of versioned migrations serve both. CI runs the full test suite on PostgreSQL and boots the amd64 Docker image on it. **B-4:** with pgvector, vectors are stored natively and searched in the database (migration 5); otherwise in-app cosine. `scripts/migrate-sqlite-to-postgres.mjs` copies an existing install and verifies row counts (see [OPERATIONS.md](OPERATIONS.md)) |
| **Your decision** | Production stays on SQLite until you choose to switch |

---

## Phase 0 — Set up, validate, and decide (2 weeks, in parallel with Phase A)

| ID | Action | Owner | Done when |
|---|---|---|---|
| 0-1 | Interview 10–15 potential buyers across data, IT, finance, operations, and compliance about how they find answers across databases and documents | Product | Notes record current tools, pain points, data sources, and security requirements |
| 0-2 | Recruit 3–5 design partners for pilots | Founder / Sales | Signed letters of intent naming the sources and use cases they will test |
| 0-3 | Rank connectors by pilot demand | Product | A ranked list of the top 15 connectors, with which partners need each one |
| 0-4 | Decide the licensing and pricing model | Founder | Decision recorded: commercial license, open core, or source-available, plus an initial price range |
| 0-5 | Review licenses of every planned third-party component, including connector libraries such as Airbyte | Engineering lead | Approved component list; no unreviewed copyleft or branding-restricted code |
| 0-6 | Write a threat model covering prompt injection, data exfiltration, SQL abuse, malicious documents, permission bypass, and cross-workspace access | Security | Each threat mapped to a mitigation item in this plan |
| 0-7 | Build an evaluation dataset with questions, expected sources, expected answers, and cases where the system should decline to answer | Product + Engineering | At least 100 labeled questions across documents, SQL, and combined questions |
| 0-8 | Make the technical decisions listed in [Decisions to make](#decisions-to-make) | Engineering lead | Decisions recorded with reasons |

**Phase 0 exit gate:** at least 3 committed design partners, a ranked connector list, and recorded technical decisions.

---

## Phase A — Trusted data connections (4–6 weeks)

### A1. Connector test environment

| ID | Action | Depends on | Done when |
|---|---|---|---|
| A-1 | Create a Docker Compose test environment with PostgreSQL, MinIO, and a mock REST API | — | One command starts all test services locally and in CI |
| A-2 | Load test data: 100,000+ database rows, 1,000+ S3 files, and paged API results | A-1 | Data loads automatically and repeatably |
| A-3 | Set up test accounts: a Snowflake trial and a Microsoft 365 developer tenant for SharePoint and OneDrive | — | Credentials stored in the test secret store, never in Git |

### A2. Test every existing connector

Existing connectors live in [connectors.ts](../src/lib/connectors.ts) and [connector-adapters.ts](../src/lib/connector-adapters.ts).

Each connector must pass these checks: normal operation, incorrect credentials, timeout, empty data, malformed data, large volume, pagination, incremental resync, and clear user-facing errors.

| ID | Connector | Test on | Additional checks | Done when |
|---|---|---|---|---|
| A-4 | PostgreSQL | Docker PostgreSQL | Read-only enforcement, query timeout, row limit, table changes, large columns | All checks pass in CI |
| A-5 | Snowflake | Trial account | Warehouse resume, large results, column types | All checks pass in a scheduled test |
| A-6 | S3-compatible storage | MinIO, then AWS S3 | Prefixes, more than 1,000 files, CSV, JSON, text, large files | All checks pass in CI |
| A-7 | REST API | Mock server and a public API | Authentication headers, paging, rate limits, error responses | All checks pass in CI |
| A-8 | SharePoint and OneDrive | Microsoft 365 developer tenant | App permissions, nested folders, file types, token refresh | All checks pass in a scheduled test |
| A-9 | Uploaded files and local sources | Sample files | ZIP files, text encodings, large CSV files, malformed JSON | All checks pass in CI |
| A-10 | Publish a connector status matrix showing tested, beta, or not supported | A-4 to A-9 | Matrix added to the README; only tested connectors are advertised |
| A-11 | Fix the highest-priority connector failures found during testing | A-4 to A-9 | All connectors needed by design partners pass |

### A3. Platform foundation

| ID | Action | Depends on | Done when |
|---|---|---|---|
| A-12 | Migrate from SQLite ([db.ts](../src/lib/db.ts)) to PostgreSQL behind the same data-access functions | 0-8 | All existing tests pass on PostgreSQL |
| A-13 | Introduce versioned schema migrations in `db/migrations/` | A-12 | Fresh install and upgrade from the previous version both succeed in CI |
| A-14 | Move raw and curated data storage behind a storage interface, supporting local disk and S3-compatible storage | A-12 | `data/lake/` writes work on local disk and MinIO |
| A-15 | Move ingestion from API requests ([ingestion.ts](../src/lib/ingestion.ts)) into background workers with a job queue | A-12 | Sync requests return a job ID; jobs retry, resume from checkpoints, and record failures |
| A-16 | Add scheduled syncs per source | A-15 | Sources sync on their configured schedule |
| A-17 | Add incremental sync using timestamps, change cursors, or file modification times | A-15 | A second sync collects only changed data |
| A-18 | Define a connector SDK with `test`, `discover`, `read`, and `incrementalRead` steps | A-15 | All existing connectors use the SDK, with documentation for adding new ones |
| A-19 | Replace the in-memory rate limiter ([rate-limit.ts](../src/lib/rate-limit.ts)) with a shared store | A-12 | Limits are enforced consistently across two app instances |
| A-20 | Add structured logs, metrics, and health checks for the app, workers, database, and storage | A-15 | Dashboard shows sync rate, failures, queue depth, query latency, and AI errors |
| A-21 | Show source freshness, sync history, and failures on the Sources screen | A-15, A-20 | Stale or failing sources are visible and send alerts |

**Phase A exit gate:** all connectors needed by design partners pass the test checklist, data is stored in PostgreSQL, and syncs run in background workers with incremental updates.

---

## Phase B — Reliable RAG (6–8 weeks)

| ID | Action | Depends on | Done when |
|---|---|---|---|
| B-1 | Parse PDF, Word, Excel, PowerPoint, HTML, and email using approved-license libraries | 0-5, A-15 | Text and tables extracted from the test document set, with page, sheet, or slide locations kept for citations |
| B-2 | Add optical character recognition (OCR) for scanned documents | B-1 | Text extracted from scanned test documents at a measured accuracy |
| B-3 | Split documents into searchable sections while keeping headings and source locations | B-1 | Each section links to its exact location in the source document |
| B-4 | Add embeddings stored in PostgreSQL with pgvector | A-12, B-3 | All sections and records have embeddings; re-embedding runs as a background job |
| B-5 | Support local and cloud embedding models | B-4 | Embeddings work with at least one local and one cloud model |
| B-6 | Combine keyword search and AI search | B-4 | Retrieval on the evaluation dataset improves compared with keyword-only search |
| B-7 | Add reranking so the best evidence appears first | B-6 | Precision of the top 5 results improves on the evaluation dataset |
| B-8 | Add metadata filters for source, date, type, and owner | B-6 | Filters work in the UI and API |
| B-9 | Generate answers with citations to exact records or document sections | B-7 | Every claim in an answer links to its supporting evidence |
| B-10 | Allow "not enough evidence" and "evidence conflicts" answers | B-9 | Decline cases in the evaluation dataset are handled correctly |
| B-11 | Add defenses against instructions hidden in retrieved documents (prompt injection) | 0-6, B-9 | Injection test cases do not change system behavior or leak data |
| B-12 | Run the evaluation dataset automatically in CI | 0-7, B-9 | Results are recorded for every build |

**Phase B exit gate:** design partners can ask document questions and receive cited answers that meet evaluation targets.

---

## Phase C — SQL plus document intelligence (6–8 weeks)

| ID | Action | Depends on | Done when |
|---|---|---|---|
| C-1 | Discover table structure, column types, relationships, and sample values from database sources | A-18 | The catalog shows tables, columns, and relationships for each database source |
| C-2 | Detect sensitive fields such as email addresses, phone numbers, ID numbers, and card numbers | C-1 | Detected fields are labeled in the catalog with a measured accuracy |
| C-3 | Build the **Catalog** screen with sources, tables, fields, documents, owners, freshness, and size | C-1 | Users can browse and search the catalog |
| C-4 | Let administrators add business descriptions and approved metrics, such as what "revenue" means | C-3 | Descriptions are used in text-to-SQL prompts |
| C-5 | Add read-only text-to-SQL limited to approved tables, with time and row limits | C-4, A-4 | Generated SQL is checked before running; unsafe or unapproved queries are rejected |
| C-6 | Show the generated SQL and its results alongside the answer | C-5 | Users can inspect the exact query behind every database-based answer |
| C-7 | Route each question to documents, SQL, or both | B-9, C-5 | Questions on the evaluation dataset are routed correctly at a measured rate |
| C-8 | Combine SQL results and document evidence in one cited answer | C-7 | Combined evaluation questions are answered with citations to both sources |
| C-9 | Calculate confidence from evidence coverage, agreement, and freshness | C-8 | Confidence levels are explained in the UI |
| C-10 | Match the same customer, product, account, or vendor across sources | C-1 | Matches show their reasons; match accuracy is measured on labeled data |
| C-11 | Block releases when evaluation results drop below targets | B-12 | CI fails when citation accuracy, SQL accuracy, or decline accuracy regresses |

**Phase C exit gate:** combined database and document questions meet evaluation targets, and users can inspect every query and citation.

---

## Phase D — Governed AI layer (6–8 weeks)

| ID | Action | Depends on | Done when |
|---|---|---|---|
| D-1 | Import access permissions from source systems where supported, such as SharePoint, Google Drive, and databases | A-18 | Users only see records and documents they can access in the original system |
| D-2 | Apply permissions to search, answers, catalog, exports, and API results | D-1 | Permission tests show no unauthorized data in any output |
| D-3 | Extend masking ([pii.ts](../src/lib/pii.ts)) to AI prompts, logs, and exports | C-2 | Leak tests show no unmasked restricted data in prompts, logs, answers, or exports |
| D-4 | Add masking rules by role and field type | D-3 | Different roles see correctly masked or unmasked fields |
| D-5 | Add controlled unmasking with a required reason and an audit record | D-4 | Unauthorized unmasking fails; every unmasking is audited |
| D-6 | Route AI calls to local or cloud models based on data sensitivity | — | Restricted data never reaches a cloud model in tests |
| D-7 | Support local models through Ollama or vLLM | D-6 | A complete question can be answered using only local models |
| D-8 | Record the model, prompt version, evidence IDs, and masking applied for each AI call | D-6 | Every answer can be traced to its model call |
| D-9 | Add retention rules and legal hold for synced data and answers | A-12 | Expired data is removed on schedule unless it is on legal hold |
| D-10 | Build a **Policies** screen for masking, retention, and AI-model rules | D-4, D-6, D-9 | Administrators can change policies without code changes; changes are audited |
| D-11 | Export audit events to SIEM tools through syslog or webhooks | — | Events arrive in a test SIEM with correct fields |
| D-12 | Test workspace isolation under load | D-2 | No cross-workspace data appears in automated or load tests |

**Phase D exit gate:** permission and leak tests pass, and restricted data is processed only by approved models.

---

## Phase E — Market-ready version 1.0 (8–10 weeks)

### Identity and security

| ID | Action | Depends on | Done when |
|---|---|---|---|
| E-1 | Add SAML single sign-on alongside existing OIDC support ([oidc.ts](../src/lib/oidc.ts)) | — | Sign-in works with at least two identity providers |
| E-2 | Add SCIM user and group provisioning | E-1 | Users and groups are created, updated, and removed automatically |
| E-3 | Store secrets in Vault or a cloud key management service, with the local key in [secrets.ts](../src/lib/secrets.ts) as a fallback | — | Credentials are read from the external store; key rotation is tested |
| E-4 | Commission an independent penetration test | Phase D | Critical and high findings are fixed and retested |
| E-5 | Prepare a security evidence pack for buyers | E-4 | Architecture, controls, test results, and policies are documented |

### Deployment and operations

| ID | Action | Depends on | Done when |
|---|---|---|---|
| E-6 | Provide a one-command Docker Compose install | Phase A | A clean machine installs and runs VynMesh from documented steps |
| E-7 | Provide a Helm chart for Kubernetes | E-6 | Install, upgrade, and rollback succeed on a test cluster |
| E-8 | Complete the signed-update acceptance test in [UPDATER.md](UPDATER.md) | E-6 | Install, failure, and rollback tests pass on the target platform |
| E-9 | Prove an offline (air-gapped) install with local models | D-7, E-6 | Full install and answers work with no internet access |
| E-10 | Test backup and restore against agreed recovery targets | A-12, A-14 | A restore test meets the recovery time and data-loss targets |
| E-11 | Test high availability for app and worker failures | E-7 | Losing one app or worker instance does not lose jobs or data |
| E-12 | Run load tests and publish supported limits, such as record count, users, and queries per minute | E-7 | Documented limits are backed by test results |

### Product and commercial readiness

| ID | Action | Depends on | Done when |
|---|---|---|---|
| E-13 | Polish onboarding: first-run setup, connecting the first source, and asking the first question | Phases A–C | A new user gets a cited answer within 15 minutes in usability tests |
| E-14 | Write installation, connector, administration, user, and API guides | — | Guides are tested by someone who did not write them |
| E-15 | Finalize pricing, packaging, and contract templates | 0-4 | Price list and contracts approved |
| E-16 | Set up support, incident response, and release processes | — | Support hours, response targets, and incident runbooks are published |
| E-17 | Publish pilot results as case studies with measured outcomes | Pilots complete | At least two approved case studies |

**Phase E exit gate:** a production deployment passes a customer security review, backup restore test, and update rollback test, and version 1.0 is released.

---

## Phase F — Growth (ongoing)

### Apps on the platform

| ID | Action | Depends on | Done when |
|---|---|---|---|
| F-1 | **Ask AI:** improve conversation history, follow-up questions, and sharing | Phase C | Usability tests and design partner feedback pass |
| F-2 | **Search:** unified search across records and documents with filters | B-8 | Users can find records and documents without asking a question |
| F-3 | **Collections:** group sources and documents by team or project | D-2 | Questions can be limited to one collection |
| F-4 | **Reports:** save, schedule, and share questions and results | C-8 | Scheduled reports run and are delivered with citations |
| F-5 | **Customer 360:** a profile combining CRM, orders, tickets, and emails | C-10 | A customer profile shows linked records from at least three sources |
| F-6 | **Investigations:** case template with evidence, notes, approval, and tamper-evident export | C-8, D-2 | A case can be completed and exported with a verifiable evidence file |

### Access and integrations

| ID | Action | Depends on | Done when |
|---|---|---|---|
| F-7 | Publish a REST API for sources, search, answers, and catalog | D-2 | API reference published; integration tests pass |
| F-8 | Add an MCP server so approved AI agents can use VynMesh with the user's permissions | F-7 | Agents cannot access data the user cannot access |
| F-9 | Add Slack and Microsoft Teams bots | F-7 | Bots return cited answers with the same permissions as the web app |
| F-10 | Add priority connectors: MySQL, SQL Server, BigQuery, Google Drive, Confluence, Jira, and Slack | A-18 | Each connector passes the Phase A test checklist |
| F-11 | Integrate an approved existing connector library for long-tail sources | 0-5, A-18 | At least 20 additional connectors pass a basic test checklist |
| F-12 | Add agent actions that run only after human approval | F-8 | Actions are approved, audited, and reversible where possible |

### Continuous improvement

| ID | Action | Owner | Done when |
|---|---|---|---|
| F-13 | Review usage, evaluation, and customer metrics monthly | Product | Monthly review notes record decisions and plan updates |
| F-14 | Start SOC 2 or ISO 27001 readiness only when customers require it | Founder + Security | Readiness plan and auditor selected; no certification claimed before issue |

---

## Rules for every item

- Every feature includes tests for normal use, failure cases, and permissions.
- Every action that reads sensitive data, changes data, calls an AI model, or exports data is audited.
- No AI answer is shown without citations, confidence, and its limits.
- No automated action runs without human approval.
- Only tested connectors are advertised.
- No certification or compliance claim is made without independent evidence.
- Documentation is updated in the same change as the feature.

## Success metrics

| Metric | Version 1.0 target |
|---|---|
| Connectors marked as tested | All connectors needed by design partners |
| Sync success rate | At least 99% of scheduled syncs |
| Claims with correct citations | At least 95% |
| Correct SQL answers on the evaluation dataset | At least 85% |
| Correct "not enough evidence" responses | At least 90% of decline cases |
| Restricted-data leaks in prompts, logs, answers, or exports | 0 |
| Permission-bypass findings | 0 |
| Time from install to first cited answer | Under 15 minutes |
| 95th-percentile answer time | Under 10 seconds for the documented supported scale |
| Design partners willing to pay | At least 2 of 3–5 pilots |

Revise these targets after Phase 0 interviews and Phase A testing.

## Decisions to make

| Decision | Options |
|---|---|
| Licensing model | Commercial license, open core, or source-available |
| Job queue | PostgreSQL-backed queue, BullMQ with Redis, or Temporal |
| Document parser | Built-in libraries or integration with an approved-license parser |
| Embedding model default | Local model, cloud model, or both |
| Local model runtime | Ollama or vLLM |
| Long-tail connector strategy | Build connectors, integrate an approved library, or both |
| SQLite after migration | Keep for local development only, or remove |

## First week

1. Build the Docker Compose test environment with PostgreSQL, MinIO, and a mock REST API (A-1, A-2).
2. Set up Snowflake and Microsoft 365 test accounts (A-3).
3. Start connector tests, beginning with PostgreSQL and S3 (A-4, A-6).
4. Start buyer interviews and design-partner outreach (0-1, 0-2).
5. Decide on the job queue and migration approach (0-8).
