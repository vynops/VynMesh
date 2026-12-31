import type { ScopeInput } from "@/lib/collections";
import { getDb } from "@/lib/db";
import { accessibleSourceIds } from "@/lib/governance";

export async function listSourcesForApi(caller: { workspaceId: string; role: string }) {
  const db = await getDb();
  const allowed = new Set(await accessibleSourceIds(db, caller.workspaceId, caller.role));
  const rows = await db.all<{ id: string; name: string; kind: string; status: string; description: string | null; owner: string | null; last_sync: string | null; record_count: number }>("select s.id, s.name, s.kind, s.status, s.description, s.owner, s.last_sync, (select count(*) from catalog_records r where r.source_id = s.id and r.removed_at is null) as record_count from sources s where s.workspace_id = ? and s.deleted_at is null order by s.created_at", [caller.workspaceId]);
  return rows.filter((row) => allowed.has(row.id)).map((row) => ({ id: row.id, name: row.name, kind: row.kind, status: row.status, description: row.description ?? "", owner: row.owner ?? "", lastSync: row.last_sync, recordCount: row.record_count }));
}

export function scopeFromParams(params: URLSearchParams): ScopeInput {
  const list = (key: string) => params.getAll(key).flatMap((value) => value.split(",")).map((value) => value.trim()).filter(Boolean);
  return { sourceIds: list("sourceId"), domains: list("type"), owner: params.get("owner") ?? undefined, collectionId: params.get("collectionId") ?? undefined, sinceDays: params.get("sinceDays") ?? undefined };
}
