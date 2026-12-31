import type { Db } from "./sql/types.ts";
import { jsonArrayElements, stringAgg } from "./sql/dialect.ts";
import { accessibleSourceIds, canUnmask, normalizeAccessRole, normalizeUnmaskRole, parseMaskedColumns, recordAclClause, recordPrincipals } from "./governance.ts";

export type CatalogField = { name: string; records: number; masked: boolean; sensitive: boolean };
export type CatalogSource = {
  id: string; name: string; kind: string; status: string; description: string; accessRole: string; unmaskRole: string; canUnmask: boolean;
  maskedColumns: string[]; records: number; restricted: number; withAcl: number; lastUpdated: string | null; domains: string[]; fields: CatalogField[];
};

const SENSITIVE_NAME = /(e-?mail|phone|mobile|ssn|social|national|passport|dob|birth|salary|wage|iban|account|card|address|tax|password|secret|token)/i;
const MAX_FIELDS = 60;

/** Per-source inventory for the Catalog screen: counts, fields, sensitivity hints, and governance settings, limited to what the caller may read. */
export async function buildCatalog(db: Db, workspaceId: string, role: string, email?: string): Promise<CatalogSource[]> {
  const allowed = await accessibleSourceIds(db, workspaceId, role);
  if (allowed.length === 0) return [];
  const acl = recordAclClause(db, recordPrincipals(role, email));
  const sources = await db.all<{ id: string; name: string; kind: string; status: string; description: string | null; access_role: string; unmask_role: string | null; masked_columns: string | null }>(`select id, name, kind, status, description, access_role, unmask_role, masked_columns from sources where workspace_id = ? and deleted_at is null and id in (${allowed.map(() => "?").join(",")}) order by name`, [workspaceId, ...allowed]);
  const stats = `select count(*) as records, sum(case when r.classification = 'restricted' then 1 else 0 end) as restricted, sum(case when r.allowed_principals is not null then 1 else 0 end) as with_acl, max(r.updated_at) as last_updated, ${stringAgg(db, "distinct r.domain")} as domains
    from catalog_records r where r.workspace_id = ? and r.source_id = ? and r.removed_at is null ${acl.clause}`;
  const fields = `select f.value as name, count(*) as records from catalog_records r, ${jsonArrayElements(db, "r.fields", "f")}
    where r.workspace_id = ? and r.source_id = ? and r.removed_at is null ${acl.clause} group by f.value order by count(*) desc, f.value limit ${MAX_FIELDS}`;
  return Promise.all(sources.map(async (source) => {
    const row = (await db.get<{ records: number; restricted: number | null; with_acl: number | null; last_updated: string | null; domains: string | null }>(stats, [workspaceId, source.id, ...acl.params]))!;
    const masked = parseMaskedColumns(source.masked_columns);
    const maskedSet = new Set(masked.map((name) => name.toLowerCase()));
    return {
      id: source.id, name: source.name, kind: source.kind, status: source.status, description: source.description ?? "",
      accessRole: normalizeAccessRole(source.access_role), unmaskRole: normalizeUnmaskRole(source.unmask_role), canUnmask: canUnmask(role, source.unmask_role ?? "none"),
      maskedColumns: masked, records: row.records, restricted: row.restricted ?? 0, withAcl: row.with_acl ?? 0, lastUpdated: row.last_updated,
      domains: row.domains ? row.domains.split(",") : [],
      fields: (await db.all<{ name: string; records: number }>(fields, [workspaceId, source.id, ...acl.params])).map((field) => ({ name: field.name, records: field.records, masked: maskedSet.has(field.name.toLowerCase()), sensitive: SENSITIVE_NAME.test(field.name) })),
    };
  }));
}

export async function setSourceDescription(db: Db, workspaceId: string, userId: string, sourceId: string, description: string) {
  const text = description.trim().slice(0, 2000);
  const result = await db.run("update sources set description = ? where id = ? and workspace_id = ? and deleted_at is null", [text, sourceId, workspaceId]);
  if (result.changes === 0) return false;
  await db.run("insert into audit_events (workspace_id, user_id, action, resource_type, resource_id, details) values (?, ?, ?, ?, ?, ?)", [workspaceId, userId, "Source description updated", "source", sourceId, JSON.stringify({ length: text.length })]);
  return true;
}
