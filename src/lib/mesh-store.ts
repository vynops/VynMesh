import { dataRoot, getDb } from "@/lib/db";
import { getLakeStorage, type LakeStats } from "@/lib/lake-storage";
import type { ConnectorKind } from "@/lib/connector-adapters";
import { encryptConfig } from "@/lib/secrets";
import { accessibleSourceIds, canUnmask, isRecordVisible, normalizeAccessRole, normalizeUnmaskRole, parseMaskedColumns, recordAclClause, recordPrincipals, type AccessRole, type UnmaskRole } from "@/lib/governance";
import { latestJobsBySource } from "@/lib/sync-jobs";
import { linkTraces } from "@/lib/tracing";

export type SourceJob = { status: "queued" | "running" | "succeeded" | "failed"; error?: string; finishedAt?: string; summary?: string };
export type Source = { id: string; name: string; kind: ConnectorKind; status: "registered" | "connected" | "attention"; lastSync: string; recordCount: number; syncIntervalMinutes: number; lastError?: string; job?: SourceJob; accessRole: AccessRole; maskedColumns: string[]; unmaskRole: UnmaskRole; canUnmask: boolean; description: string; owner: string; aiPolicy: AiPolicy; retentionDays: number; legalHold: boolean };
export type AiPolicy = "allow" | "extractive-only";
export type ConfidenceDetail = { score: number; level: "high" | "medium" | "low"; factors: Array<{ name: string; score: number; note: string }> };
export type Activity = { id: string; title: string; detail: string; tone: "orange" | "lime" | "blue" | "purple" };
export type Investigation = { id: string; question: string; status: "queued" | "investigating" | "complete"; confidence: number; createdAt: string; answer?: string; evidence: Evidence[]; declined?: boolean; retrieval?: string; warnings?: string[]; sql?: Array<{ sourceName: string; sql: string; rows: number }>; confidenceDetail?: ConfidenceDetail; traceIds?: number[] };
export type CatalogRecord = { id: string; sourceId: string; sourceName: string; domain: "structured" | "semi-structured" | "unstructured"; title: string; content: string; fields: string[] };
export type Evidence = { id: string; sourceId?: string; sourceName: string; title: string; domain: CatalogRecord["domain"]; excerpt: string; relevance: number; citation?: string };
export type { LakeStats };
export type IndexStats = { chunks: number; embedded: number; embeddingModel: string; activeJobs: number };
export type MeshState = { workspace: string; sources: Source[]; records: CatalogRecord[]; recordTotal: number; activities: Activity[]; investigations: Investigation[]; policyPosture: number; dataVolume: number; lake: LakeStats; index: IndexStats };

const RECORDS_IN_STATE = 200;

/** Everything returned is limited to sources the role may read; answers that used a hidden source are hidden too. */
export async function getMeshState(workspaceId: string, role = "owner", email?: string): Promise<MeshState> {
  const db = getDb();
  const workspace = db.prepare("select name from workspaces where id = ?").get(workspaceId) as { name: string } | undefined;
  if (!workspace) throw new Error("Workspace not found.");
  const allowed = new Set(accessibleSourceIds(db, workspaceId, role));
  const principals = recordPrincipals(role, email);
  const acl = recordAclClause(principals);

  const jobs = latestJobsBySource(db, workspaceId);
  const sourceRows = (db.prepare("select s.id, s.name, s.kind, s.status, s.last_sync, s.last_error, s.sync_interval_minutes, s.access_role, s.masked_columns, s.unmask_role, s.description, s.owner, s.ai_policy, s.retention_days, s.legal_hold, count(r.id) as record_count from sources s left join catalog_records r on r.source_id = s.id and r.removed_at is null where s.workspace_id = ? and s.deleted_at is null group by s.id order by s.created_at").all(workspaceId) as Array<{ id: string; name: string; kind: Source["kind"]; status: Source["status"]; last_sync: string | null; last_error: string | null; sync_interval_minutes: number; access_role: string | null; masked_columns: string | null; unmask_role: string | null; description: string | null; owner: string | null; ai_policy: string | null; retention_days: number | null; legal_hold: number | null; record_count: number }>).filter((source) => allowed.has(source.id));
  const sources = sourceRows.map((source) => {
    const job = jobs.get(source.id);
    return { id: source.id, name: source.name, kind: source.kind, status: source.status, lastSync: source.last_sync ? relativeTime(source.last_sync) : "never", recordCount: source.record_count, syncIntervalMinutes: source.sync_interval_minutes ?? 0, lastError: source.last_error ?? undefined, accessRole: normalizeAccessRole(source.access_role), maskedColumns: parseMaskedColumns(source.masked_columns), unmaskRole: normalizeUnmaskRole(source.unmask_role), canUnmask: canUnmask(role, source.unmask_role ?? "none"), description: source.description ?? "", owner: source.owner ?? "", aiPolicy: normalizeAiPolicy(source.ai_policy), retentionDays: source.retention_days ?? 0, legalHold: Boolean(source.legal_hold), job: job ? { status: job.status, error: job.error ?? undefined, finishedAt: job.finished_at ?? undefined, summary: jobSummary(job.result) } : undefined };
  });

  const allowedList = [...allowed];
  const inAllowed = allowedList.length ? `source_id in (${allowedList.map(() => "?").join(",")})` : "0";
  const recordTotal = (db.prepare(`select count(*) as count from catalog_records r where workspace_id = ? and removed_at is null and ${inAllowed} ${acl.clause}`).get(workspaceId, ...allowedList, ...acl.params) as { count: number }).count;
  const recordRows = db.prepare(`select id, source_id, source_name, domain, title, redacted_content, fields from catalog_records r where workspace_id = ? and removed_at is null and ${inAllowed} ${acl.clause} order by updated_at desc limit ?`).all(workspaceId, ...allowedList, ...acl.params, RECORDS_IN_STATE) as Array<{ id: string; source_id: string; source_name: string; domain: CatalogRecord["domain"]; title: string; redacted_content: string; fields: string }>;
  const records = recordRows.map((record) => ({ id: record.id, sourceId: record.source_id, sourceName: record.source_name, domain: record.domain, title: record.title, content: record.redacted_content, fields: JSON.parse(record.fields) as string[] }));

  const investigations = loadInvestigations(workspaceId, allowed, principals).slice(0, 10);

  const activityRows = db.prepare("select id, action, resource_id, created_at from audit_events where workspace_id = ? order by created_at desc limit 8").all(workspaceId) as Array<{ id: number; action: string; resource_id: string | null; created_at: string }>;
  const activities = activityRows.map((event) => ({ id: String(event.id), title: event.action, detail: `${event.resource_id ?? "workspace"} · ${relativeTime(event.created_at)}`, tone: "blue" as const }));

  const lake = computeLakeStats();
  const index = db.prepare("select count(*) as chunks, count(embedding) as embedded from record_chunks c join catalog_records r on r.id = c.record_id where c.workspace_id = ? and r.removed_at is null").get(workspaceId) as { chunks: number; embedded: number };
  const embeddingModel = (db.prepare("select ai_embedding_model from workspace_settings where workspace_id = ?").get(workspaceId) as { ai_embedding_model: string | null } | undefined)?.ai_embedding_model ?? "";
  const activeJobs = (db.prepare("select count(*) as count from sync_jobs where workspace_id = ? and status in ('queued','running')").get(workspaceId) as { count: number }).count;
  return { workspace: workspace.name, policyPosture: 98.4, dataVolume: Number((lake.bytes / (1024 * 1024)).toFixed(3)), sources, records, recordTotal, investigations, activities, lake, index: { ...index, embeddingModel, activeJobs } };
}

/** Saved answers the caller may still see: every cited source and record must remain visible to them. */
function loadInvestigations(workspaceId: string, allowed: Set<string>, principals: string[] | undefined, investigationId?: string): Investigation[] {
  const db = getDb();
  const investigationRows = db.prepare(`select id, question, status, confidence, answer, details, created_at from investigations where workspace_id = ? ${investigationId ? "and id = ?" : ""} order by created_at desc, rowid desc limit 30`).all(...(investigationId ? [workspaceId, investigationId] : [workspaceId])) as Array<{ id: string; question: string; status: Investigation["status"]; confidence: number; answer: string | null; details: string | null; created_at: string }>;
  const evidenceStatement = db.prepare("select e.record_id as id, e.relevance, e.excerpt, e.citation, r.source_id, r.source_name, r.domain, r.allowed_principals from investigation_evidence e join catalog_records r on r.id = e.record_id where e.investigation_id = ? order by e.rowid");
  return investigationRows.map((row) => {
    const details = parseDetails(row.details);
    const storedRows = evidenceStatement.all(row.id) as Array<{ id: string; relevance: number; excerpt: string; citation: string; source_id: string; source_name: string; domain: CatalogRecord["domain"]; allowed_principals: string | null }>;
    const visible = storedRows.every((evidence) => isRecordVisible(evidence.allowed_principals, principals));
    const stored = storedRows.map((evidence) => ({ id: evidence.id, sourceId: evidence.source_id, sourceName: evidence.source_name, title: evidence.citation.split(":").slice(1).join(":") || evidence.citation, domain: evidence.domain, excerpt: evidence.excerpt, relevance: Number(evidence.relevance), citation: evidence.citation }));
    const evidence = [...(details.extraEvidence ?? []), ...stored].sort((a, b) => citationNumber(a.citation) - citationNumber(b.citation));
    return { id: row.id, question: row.question, status: row.status, confidence: Number(row.confidence), answer: row.answer ?? undefined, createdAt: row.created_at, declined: details.declined, retrieval: details.retrieval, warnings: details.warnings, sql: details.sql, confidenceDetail: details.confidenceDetail, traceIds: details.traceIds, evidence, visible };
  }).flatMap(({ visible, ...investigation }) => visible ? [investigation] : []).filter((investigation) => investigation.evidence.every((evidence) => !evidence.sourceId || allowed.has(evidence.sourceId)));

}

export function getInvestigation(workspaceId: string, role: string, email: string | undefined, investigationId: string) {
  return loadInvestigations(workspaceId, new Set(accessibleSourceIds(getDb(), workspaceId, role)), recordPrincipals(role, email), investigationId)[0];
}

export async function addSource(workspaceId: string, userId: string, input: { name: string; kind: ConnectorKind; locator: string; secretConfig?: Record<string, string>; syncIntervalMinutes?: number; accessRole?: AccessRole; maskedColumns?: string[]; unmaskRole?: UnmaskRole; description?: string }) {
  const db = getDb();
  const id = `source-${crypto.randomUUID()}`;
  db.prepare("insert into sources (id, workspace_id, name, kind, locator, secret_config, sync_interval_minutes, access_role, masked_columns, unmask_role, description) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(id, workspaceId, input.name, input.kind, input.locator, input.secretConfig ? encryptConfig(input.secretConfig) : null, normalizeInterval(input.syncIntervalMinutes), input.accessRole ?? "viewer", JSON.stringify(input.maskedColumns ?? []), input.unmaskRole ?? "none", input.description ?? "");
  db.prepare("insert into audit_events (workspace_id, user_id, action, resource_type, resource_id, details) values (?, ?, ?, ?, ?, ?)").run(workspaceId, userId, "Source connected", "source", id, JSON.stringify({ kind: input.kind, accessRole: input.accessRole ?? "viewer", maskedColumns: input.maskedColumns ?? [], unmaskRole: input.unmaskRole ?? "none" }));
  return id;
}

export function updateSource(workspaceId: string, userId: string, sourceId: string, input: { name: string; kind: ConnectorKind; locator?: string; secretConfig?: Record<string, string>; syncIntervalMinutes?: number; accessRole?: AccessRole; maskedColumns?: string[]; unmaskRole?: UnmaskRole }) {
  const db = getDb();
  const existing = db.prepare("select id from sources where id = ? and workspace_id = ? and deleted_at is null").get(sourceId, workspaceId) as { id: string } | undefined;
  if (!existing) throw new Error("Source not found in this workspace.");
  db.prepare("update sources set name = ?, kind = ?, locator = coalesce(nullif(?, ''), locator), secret_config = coalesce(?, secret_config), sync_interval_minutes = coalesce(?, sync_interval_minutes), access_role = coalesce(?, access_role), masked_columns = coalesce(?, masked_columns), unmask_role = coalesce(?, unmask_role), sync_cursor = null, status = 'registered', last_sync = null where id = ? and workspace_id = ?").run(input.name, input.kind, input.locator ?? "", input.secretConfig ? encryptConfig(input.secretConfig) : null, input.syncIntervalMinutes === undefined ? null : normalizeInterval(input.syncIntervalMinutes), input.accessRole ?? null, input.maskedColumns === undefined ? null : JSON.stringify(input.maskedColumns), input.unmaskRole ?? null, sourceId, workspaceId);
  db.prepare("insert into audit_events (workspace_id, user_id, action, resource_type, resource_id, details) values (?, ?, ?, ?, ?, ?)").run(workspaceId, userId, "Source updated", "source", sourceId, JSON.stringify({ kind: input.kind, ...(input.accessRole ? { accessRole: input.accessRole } : {}), ...(input.maskedColumns ? { maskedColumns: input.maskedColumns } : {}), ...(input.unmaskRole ? { unmaskRole: input.unmaskRole } : {}) }));
}

export function setSourceSchedule(workspaceId: string, userId: string, sourceId: string, minutes: number) {
  const db = getDb();
  const changed = db.prepare("update sources set sync_interval_minutes = ? where id = ? and workspace_id = ? and deleted_at is null").run(normalizeInterval(minutes), sourceId, workspaceId).changes;
  if (!changed) throw new Error("Source not found in this workspace.");
  db.prepare("insert into audit_events (workspace_id, user_id, action, resource_type, resource_id, details) values (?, ?, ?, ?, ?, ?)").run(workspaceId, userId, "Source schedule changed", "source", sourceId, JSON.stringify({ syncIntervalMinutes: normalizeInterval(minutes) }));
}

/** Records referenced by saved answers are kept (as removed) so answer history stays intact. */
export function deleteSource(workspaceId: string, userId: string, sourceId: string) {
  const db = getDb();
  const source = db.prepare("select id from sources where id = ? and workspace_id = ? and deleted_at is null").get(sourceId, workspaceId) as { id: string } | undefined;
  if (!source) throw new Error("Source not found in this workspace.");
  db.transaction(() => {
    db.prepare("delete from chunk_fts where record_id in (select id from catalog_records where source_id = ?)").run(sourceId);
    db.prepare("delete from record_chunks where source_id = ?").run(sourceId);
    db.prepare("delete from catalog_fts where id in (select id from catalog_records where source_id = ?)").run(sourceId);
    db.prepare("delete from catalog_records where source_id = ? and id not in (select record_id from investigation_evidence)").run(sourceId);
    const referenced = (db.prepare("select count(*) as count from catalog_records where source_id = ?").get(sourceId) as { count: number }).count;
    db.prepare("delete from sync_jobs where source_id = ? and status in ('queued','succeeded','failed')").run(sourceId);
    if (referenced > 0) {
      // Tombstone the source so answer history still resolves its evidence; the name is freed for reuse.
      db.prepare("update catalog_records set removed_at = coalesce(removed_at, datetime('now')) where source_id = ?").run(sourceId);
      db.prepare("update sources set name = name || ' (deleted ' || substr(id, 8, 8) || ')', status = 'attention', sync_interval_minutes = 0, secret_config = null, deleted_at = datetime('now') where id = ?").run(sourceId);
    } else {
      db.prepare("delete from sources where id = ? and workspace_id = ?").run(sourceId, workspaceId);
    }
  })();
  const lake = getLakeStorage(dataRoot);
  lake.removePrefix(`raw/${sourceId}`);
  lake.removePrefix(`curated/${sourceId}`);
  db.prepare("insert into audit_events (workspace_id, user_id, action, resource_type, resource_id, details) values (?, ?, ?, ?, ?, ?)").run(workspaceId, userId, "Source deleted", "source", sourceId, "{}");
}

export async function createInvestigation(workspaceId: string, userId: string, question: string, evidence: Evidence[], answer: string, model: string, confidence: number, details: { declined: boolean; retrieval: string; warnings: string[]; sql?: Investigation["sql"]; confidenceDetail?: ConfidenceDetail; traceIds?: number[] }) {
  const db = getDb();
  const id = `investigation-${crypto.randomUUID()}`;
  // SQL results have no catalog record, so they are stored with the investigation details instead.
  const extraEvidence = evidence.filter((item) => item.id.startsWith("sql:"));
  db.transaction(() => {
    db.prepare("insert into investigations (id, workspace_id, user_id, question, status, confidence, answer, model, details) values (?, ?, ?, ?, 'complete', ?, ?, ?, ?)").run(id, workspaceId, userId, question, confidence, answer, model, JSON.stringify({ ...details, ...(extraEvidence.length ? { extraEvidence } : {}) }));
    const insertEvidence = db.prepare("insert or ignore into investigation_evidence (investigation_id, record_id, relevance, excerpt, citation) values (?, ?, ?, ?, ?)");
    for (const item of evidence) if (!item.id.startsWith("sql:")) insertEvidence.run(id, item.id, item.relevance, item.excerpt, item.citation ?? `${item.sourceName}:${item.title}`);
    if (details.traceIds?.length) linkTraces(db, workspaceId, details.traceIds, id);
    const { confidenceDetail, ...auditDetails } = details;
    db.prepare("insert into audit_events (workspace_id, user_id, action, resource_type, resource_id, details) values (?, ?, ?, ?, ?, ?)").run(workspaceId, userId, "Grounded question answered", "investigation", id, JSON.stringify({ evidenceCount: evidence.length, confidence, confidenceLevel: confidenceDetail?.level, sources: [...new Set(evidence.map((item) => item.sourceName))], ...auditDetails }));
  })();
  return id;
}

function citationNumber(citation?: string) { const match = /^\[(\d+)\]/.exec(citation ?? ""); return match ? Number(match[1]) : Number.MAX_SAFE_INTEGER; }
function normalizeInterval(minutes?: number) { const value = Math.round(Number(minutes ?? 0)); return Number.isFinite(value) && value > 0 ? Math.min(Math.max(value, 5), 7 * 24 * 60) : 0; }
export function normalizeAiPolicy(value: unknown): AiPolicy { return value === "extractive-only" ? "extractive-only" : "allow"; }
function parseDetails(value: string | null): { declined?: boolean; retrieval?: string; warnings?: string[]; sql?: Investigation["sql"]; extraEvidence?: Evidence[]; confidenceDetail?: ConfidenceDetail; traceIds?: number[] } { try { return value ? JSON.parse(value) : {}; } catch { return {}; } }
function jobSummary(result: string | null) {
  if (!result) return undefined;
  try {
    const parsed = JSON.parse(result) as { recordsRead?: number; added?: number; updated?: number; removed?: number; unchanged?: number; skipped?: string };
    if (parsed.skipped) return `Skipped: ${parsed.skipped}`;
    if (parsed.recordsRead === undefined) return undefined;
    return `${parsed.recordsRead} read · ${parsed.added ?? 0} new · ${parsed.updated ?? 0} changed · ${parsed.removed ?? 0} removed`;
  } catch { return undefined; }
}

function computeLakeStats(): LakeStats {
  return getLakeStorage(dataRoot).stats();
}

function relativeTime(value: string) { const minutes = Math.max(0, Math.round((Date.now() - new Date(`${value}Z`).getTime()) / 60000)); return minutes < 1 ? "just now" : minutes < 60 ? `${minutes} min ago` : `${Math.round(minutes / 60)} hr ago`; }
