import type { Db } from "./sql/types.ts";
import { accessibleSourceIds } from "./governance.ts";
import type { RetrievalFilters } from "./retrieval.ts";

export type Collection = { id: string; name: string; description: string; sourceIds: string[]; createdAt: string };
export type ScopeInput = { sourceIds?: unknown; domains?: unknown; owner?: unknown; collectionId?: unknown; sinceDays?: unknown };

/** Matches no source: an empty sourceIds list means "all sources" everywhere else. */
export const NO_SOURCES = ["__no-matching-source__"];
const DOMAINS = new Set(["structured", "semi-structured", "unstructured"]);

/** Collections only list sources the role may read; a collection whose sources are all hidden is hidden. */
export async function listCollections(db: Db, workspaceId: string, role: string): Promise<Collection[]> {
  const allowed = new Set(await accessibleSourceIds(db, workspaceId, role));
  const rows = await db.all<{ id: string; name: string; description: string; created_at: string }>("select id, name, description, created_at from collections where workspace_id = ? order by name", [workspaceId]);
  const members = "select cs.source_id from collection_sources cs join sources s on s.id = cs.source_id where cs.collection_id = ? and s.deleted_at is null";
  const privileged = role === "owner" || role === "admin";
  return (await Promise.all(rows.map(async (row) => ({ id: row.id, name: row.name, description: row.description, createdAt: row.created_at, sourceIds: (await db.all<{ source_id: string }>(members, [row.id])).map((member) => member.source_id).filter((id) => allowed.has(id)) }))))
    .filter((collection) => privileged || collection.sourceIds.length > 0);
}

export async function saveCollection(db: Db, workspaceId: string, userId: string, input: { id?: string; name: string; description?: string; sourceIds: string[] }) {
  const name = input.name.trim().slice(0, 80);
  if (!name) throw new Error("Collection name is required.");
  const known = new Set((await db.all<{ id: string }>("select id from sources where workspace_id = ? and deleted_at is null", [workspaceId])).map((row) => row.id));
  const sourceIds = [...new Set(input.sourceIds)].filter((id) => known.has(id));
  const id = input.id ?? `collection-${crypto.randomUUID()}`;
  await db.transaction(async () => {
    if (input.id) {
      const changed = (await db.run("update collections set name = ?, description = ? where id = ? and workspace_id = ?", [name, input.description?.slice(0, 500) ?? "", id, workspaceId])).changes;
      if (!changed) throw new Error("Collection not found.");
      await db.run("delete from collection_sources where collection_id = ?", [id]);
    } else {
      await db.run("insert into collections (id, workspace_id, name, description, created_by) values (?, ?, ?, ?, ?)", [id, workspaceId, name, input.description?.slice(0, 500) ?? "", userId]);
    }
    const insert = "insert into collection_sources (collection_id, source_id) values (?, ?)";
    for (const sourceId of sourceIds) await db.run(insert, [id, sourceId]);
    await db.run("insert into audit_events (workspace_id, user_id, action, resource_type, resource_id, details) values (?, ?, ?, ?, ?, ?)", [workspaceId, userId, input.id ? "Collection updated" : "Collection created", "collection", id, JSON.stringify({ name, sourceIds })]);
  });
  return id;
}

export async function deleteCollection(db: Db, workspaceId: string, userId: string, id: string) {
  const changed = (await db.run("delete from collections where id = ? and workspace_id = ?", [id, workspaceId])).changes;
  if (!changed) throw new Error("Collection not found.");
  await db.run("delete from collection_sources where collection_id = ?", [id]);
  await db.run("insert into audit_events (workspace_id, user_id, action, resource_type, resource_id, details) values (?, ?, ?, ?, ?, ?)", [workspaceId, userId, "Collection deleted", "collection", id, "{}"]);
}

/** Turns user-facing filters (source, type, owner, collection, age) into retrieval filters; source access is still enforced by the caller. */
export async function resolveScope(db: Db, workspaceId: string, input: ScopeInput): Promise<RetrievalFilters> {
  let sourceIds: string[] | undefined = Array.isArray(input.sourceIds) ? input.sourceIds.filter((id): id is string => typeof id === "string" && id.trim() !== "").slice(0, 50) : undefined;
  if (sourceIds?.length === 0) sourceIds = undefined;
  const narrow = (ids: string[]) => { sourceIds = sourceIds ? sourceIds.filter((id) => ids.includes(id)) : ids; };
  if (typeof input.owner === "string" && input.owner.trim()) narrow((await db.all<{ id: string }>("select id from sources where workspace_id = ? and lower(owner) = lower(?)", [workspaceId, input.owner.trim()])).map((row) => row.id));
  if (typeof input.collectionId === "string" && input.collectionId) narrow((await db.all<{ source_id: string }>("select cs.source_id from collection_sources cs join collections c on c.id = cs.collection_id where c.id = ? and c.workspace_id = ?", [input.collectionId, workspaceId])).map((row) => row.source_id));
  const domains = (Array.isArray(input.domains) ? input.domains : typeof input.domains === "string" && input.domains ? [input.domains] : []).filter((domain): domain is string => typeof domain === "string" && DOMAINS.has(domain));
  const sinceDays = Number(input.sinceDays ?? 0);
  const updatedAfter = Number.isFinite(sinceDays) && sinceDays > 0 ? new Date(Date.now() - Math.min(sinceDays, 3650) * 86_400_000).toISOString().slice(0, 19).replace("T", " ") : undefined;
  return { ...(sourceIds ? { sourceIds: sourceIds.length ? sourceIds : NO_SOURCES } : {}), ...(domains.length ? { domains } : {}), ...(updatedAfter ? { updatedAfter } : {}) };
}
