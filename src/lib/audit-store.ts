import { getDb } from "@/lib/db";
import { clientKey } from "@/lib/rate-limit";

export type AuditEntry = { id: number; ts: string; actor: string; action: string; resourceType: string; resourceId: string | null; detail: string; ip: string };

export async function recordAudit(workspaceId: string, userId: string | null, action: string, resourceType: string, resourceId: string | null, details: Record<string, unknown> = {}, request?: Request) {
  const ip = request ? clientKey(request) : undefined;
  await (await getDb()).run("insert into audit_events (workspace_id, user_id, action, resource_type, resource_id, details) values (?, ?, ?, ?, ?, ?)", [workspaceId, userId, action, resourceType, resourceId, JSON.stringify(ip && ip !== "unknown" ? { ...details, ip } : details)]);
}

function describe(details: Record<string, unknown>) {
  return Object.entries(details).filter(([key, value]) => key !== "ip" && value !== null && value !== undefined && value !== "")
    .map(([key, value]) => `${key}: ${typeof value === "object" ? JSON.stringify(value) : String(value)}`).join(", ");
}

export async function listAuditEvents(workspaceId: string, limit: number): Promise<AuditEntry[]> {
  const rows = await (await getDb()).all<{ id: number; created_at: string; action: string; resource_type: string; resource_id: string | null; details: string; email: string | null; display_name: string | null }>(`select a.id, a.created_at, a.action, a.resource_type, a.resource_id, a.details, u.email, u.display_name
    from audit_events a left join users u on u.id = a.user_id
    where a.workspace_id = ? order by a.id desc limit ?`, [workspaceId, limit]);
  return rows.map((row) => {
    let details: Record<string, unknown> = {};
    try { const parsed: unknown = JSON.parse(row.details); if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) details = parsed as Record<string, unknown>; } catch { details = {}; }
    return {
      id: row.id,
      // SQLite datetime('now') is UTC without a zone marker.
      ts: `${row.created_at.replace(" ", "T")}Z`,
      actor: row.email ?? (row.display_name || "System"),
      action: row.action,
      resourceType: row.resource_type,
      resourceId: row.resource_id,
      detail: describe(details),
      ip: typeof details.ip === "string" ? details.ip : "—",
    };
  });
}
