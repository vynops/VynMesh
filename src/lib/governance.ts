import type { Db } from "./sql/types.ts";
import { jsonArrayContainsAny } from "./sql/dialect.ts";

export type AccessRole = "viewer" | "analyst" | "admin" | "owner";
const ROLE_RANK: Record<AccessRole, number> = { viewer: 0, analyst: 1, admin: 2, owner: 3 };

export function normalizeAccessRole(value: unknown): AccessRole {
  return value === "analyst" || value === "admin" || value === "owner" ? value : "viewer";
}

export function canAccessSource(userRole: string, sourceAccessRole: string) {
  return (ROLE_RANK[userRole as AccessRole] ?? -1) >= ROLE_RANK[normalizeAccessRole(sourceAccessRole)];
}

/** Source ids (including deleted ones, for answer history) that a role may read. */
export async function accessibleSourceIds(db: Db, workspaceId: string, role: string) {
  const rows = await db.all<{ id: string; access_role: string | null }>("select id, access_role from sources where workspace_id = ?", [workspaceId]);
  return rows.filter((row) => canAccessSource(role, row.access_role ?? "viewer")).map((row) => row.id);
}

/** Intersects a caller-supplied source filter with what the role may read; never widens access. */
export function restrictSourceFilter(requested: string[] | undefined, allowed: string[]) {
  const allowedSet = new Set(allowed);
  return requested?.length ? requested.filter((id) => allowedSet.has(id)) : allowed;
}

/** Admins and owners manage source credentials and so are not limited by synced record permissions. */
export function bypassesRecordAcl(role: string) { return role === "owner" || role === "admin"; }

/** Principals a user matches in record ACLs, or undefined when record ACLs do not apply to the role. */
export function recordPrincipals(role: string, email: string | undefined) {
  if (bypassesRecordAcl(role)) return undefined;
  return email ? ["*", email.trim().toLowerCase()] : ["*"];
}

/** SQL predicate on catalog_records alias `r`: rows without an ACL, or whose ACL contains one of the principals. */
export function recordAclClause(db: Pick<Db, "dialect">, principals: string[] | undefined) {
  if (!principals) return { clause: "", params: [] as string[] };
  return { clause: `and (r.allowed_principals is null or ${jsonArrayContainsAny(db, "r.allowed_principals", principals.length)})`, params: principals };
}

export function isRecordVisible(allowedPrincipals: string | null, principals: string[] | undefined) {
  if (!principals || allowedPrincipals === null) return true;
  try { const list = JSON.parse(allowedPrincipals) as string[]; return list.some((principal) => principals.includes(principal)); } catch { return false; }
}

export type UnmaskRole = AccessRole | "none";
export function normalizeUnmaskRole(value: unknown): UnmaskRole { return value === "viewer" || value === "analyst" || value === "admin" || value === "owner" ? value : "none"; }
export function canUnmask(userRole: string, unmaskRole: string) { const normalized = normalizeUnmaskRole(unmaskRole); return normalized !== "none" && canAccessSource(userRole, normalized); }

export function parseMaskedColumns(value: unknown): string[] {
  const list = Array.isArray(value) ? value : typeof value === "string" ? (() => { try { const parsed = JSON.parse(value); return Array.isArray(parsed) ? parsed : value.split(","); } catch { return value.split(","); } })() : [];
  return [...new Set(list.map((item) => String(item).trim()).filter((item) => /^[\p{L}\p{N}_ .-]{1,64}$/u.test(item)))].slice(0, 50);
}

function escapeRegex(value: string) { return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }

/**
 * Masks configured columns in an ingested record. Row text is `field: value. field: value` in `fields` order,
 * so each value is bounded by the next field's label; JSON-shaped content is masked by key.
 */
export function maskRecordColumns<T extends { content: string; fields: string[]; entityKeys: Record<string, string> }>(record: T, columns: string[]): T {
  if (columns.length === 0) return record;
  const wanted = new Set(columns.map((column) => column.toLowerCase()));
  const targets = record.fields.filter((field) => wanted.has(field.toLowerCase()));
  if (targets.length === 0) return record;
  let content = record.content;
  for (const field of targets) {
    const name = escapeRegex(field);
    content = content.replace(new RegExp(`("${name}"\\s*:\\s*)("(?:[^"\\\\]|\\\\.)*"|-?\\d+(?:\\.\\d+)?(?:e[+-]?\\d+)?|true|false|null)`, "gi"), "$1\"[masked]\"");
    const nextLabels = record.fields.slice(record.fields.indexOf(field) + 1).map((next) => `\\. ${escapeRegex(next)}: `);
    const until = nextLabels.length ? `(?=${nextLabels.join("|")}|$)` : "$";
    content = content.replace(new RegExp(`(^|\\. )(${name}: )[\\s\\S]*?${until}`, "g"), "$1$2[masked]");
  }
  const removedValues = Object.entries(record.entityKeys).filter(([key, value]) => wanted.has(key.toLowerCase()) && value.length > 0).map(([, value]) => value);
  const entityKeys = Object.fromEntries(Object.entries(record.entityKeys).filter(([key]) => !wanted.has(key.toLowerCase())));
  const title = "title" in record && typeof record.title === "string" ? removedValues.reduce((text, value) => text.split(value).join("[masked]"), record.title) : undefined;
  return { ...record, content, entityKeys, ...(title === undefined ? {} : { title }) };
}

export type AuditExportRow = { id: number; created_at: string; user_email: string | null; action: string; resource_type: string; resource_id: string | null; details: string };

export async function listAuditForExport(db: Db, workspaceId: string, from?: string, to?: string, limit = 50_000) {
  return await db.all<AuditExportRow>(`select a.id, a.created_at, u.email as user_email, a.action, a.resource_type, a.resource_id, a.details from audit_events a left join users u on u.id = a.user_id
    where a.workspace_id = ? and (? is null or a.created_at >= ?) and (? is null or a.created_at < ?) order by a.created_at, a.id limit ?`, [workspaceId, from ?? null, from ?? null, to ?? null, to ?? null, limit]);
}

function csvCell(value: unknown) {
  let text = value === null || value === undefined ? "" : String(value);
  // Prevent spreadsheet formula injection when the CSV is opened in Excel.
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, "\"\"")}"` : text;
}

export function auditToCsv(rows: AuditExportRow[]) {
  const header = ["id", "created_at_utc", "user", "action", "resource_type", "resource_id", "details"];
  return [header.join(","), ...rows.map((row) => [row.id, row.created_at, row.user_email, row.action, row.resource_type, row.resource_id, row.details].map(csvCell).join(","))].join("\r\n") + "\r\n";
}
