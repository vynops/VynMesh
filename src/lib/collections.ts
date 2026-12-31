import type Database from "better-sqlite3";
import { accessibleSourceIds } from "./governance.ts";
import type { RetrievalFilters } from "./retrieval.ts";

export type Collection = { id: string; name: string; description: string; sourceIds: string[]; createdAt: string };
export type ScopeInput = { sourceIds?: unknown; domains?: unknown; owner?: unknown; collectionId?: unknown; sinceDays?: unknown };

/** Matches no source: an empty sourceIds list means "all sources" everywhere else. */
export const NO_SOURCES = ["__no-matching-source__"];
const DOMAINS = new Set(["structured", "semi-structured", "unstructured"]);

/** Collections only list sources the role may read; a collection whose sources are all hidden is hidden. */
export function listCollections(db: Database.Database, workspaceId: string, role: string): Collection[] {
  const allowed = new Set(accessibleSourceIds(db, workspaceId, role));
  const rows = db.prepare("select id, name, description, created_at from collections where workspace_id = ? order by name").all(workspaceId) as Array<{ id: string; name: string; description: string; created_at: string }>;
  const members = db.prepare("select cs.source_id from collection_sources cs join sources s on s.id = cs.source_id where cs.collection_id = ? and s.deleted_at is null");
  const privileged = role === "owner" || role === "admin";
  return rows.map((row) => ({ id: row.id, name: row.name, description: row.description, createdAt: row.created_at, sourceIds: (members.all(row.id) as Array<{ source_id: string }>).map((member) => member.source_id).filter((id) => allowed.has(id)) }))
    .filter((collection) => privileged || collection.sourceIds.length > 0);
}

export function saveCollection(db: Database.Database, workspaceId: string, userId: string, input: { id?: string; name: string; description?: string; sourceIds: string[] }) {
  const name = input.name.trim().slice(0, 80);
  if (!name) throw new Error("Collection name is required.");
  const known = new Set((db.prepare("select id from sources where workspace_id = ? and deleted_at is null").all(workspaceId) as Array<{ id: string }>).map((row) => row.id));
  const sourceIds = [...new Set(input.sourceIds)].filter((id) => known.has(id));
  const id = input.id ?? `collection-${crypto.randomUUID()}`;
  db.transaction(() => {
    if (input.id) {
      const changed = db.prepare("update collections set name = ?, description = ? where id = ? and workspace_id = ?").run(name, input.description?.slice(0, 500) ?? "", id, workspaceId).changes;
      if (!changed) throw new Error("Collection not found.");
      db.prepare("delete from collection_sources where collection_id = ?").run(id);
    } else {
      db.prepare("insert into collections (id, workspace_id, name, description, created_by) values (?, ?, ?, ?, ?)").run(id, workspaceId, name, input.description?.slice(0, 500) ?? "", userId);
    }
    const insert = db.prepare("insert into collection_sources (collection_id, source_id) values (?, ?)");
    for (const sourceId of sourceIds) insert.run(id, sourceId);
    db.prepare("insert into audit_events (workspace_id, user_id, action, resource_type, resource_id, details) values (?, ?, ?, ?, ?, ?)").run(workspaceId, userId, input.id ? "Collection updated" : "Collection created", "collection", id, JSON.stringify({ name, sourceIds }));
  })();
  return id;
}

export function deleteCollection(db: Database.Database, workspaceId: string, userId: string, id: string) {
  const changed = db.prepare("delete from collections where id = ? and workspace_id = ?").run(id, workspaceId).changes;
  if (!changed) throw new Error("Collection not found.");
  db.prepare("delete from collection_sources where collection_id = ?").run(id);
  db.prepare("insert into audit_events (workspace_id, user_id, action, resource_type, resource_id, details) values (?, ?, ?, ?, ?, ?)").run(workspaceId, userId, "Collection deleted", "collection", id, "{}");
}

/** Turns user-facing filters (source, type, owner, collection, age) into retrieval filters; source access is still enforced by the caller. */
export function resolveScope(db: Database.Database, workspaceId: string, input: ScopeInput): RetrievalFilters {
  let sourceIds: string[] | undefined = Array.isArray(input.sourceIds) ? input.sourceIds.filter((id): id is string => typeof id === "string" && id.trim() !== "").slice(0, 50) : undefined;
  if (sourceIds?.length === 0) sourceIds = undefined;
  const narrow = (ids: string[]) => { sourceIds = sourceIds ? sourceIds.filter((id) => ids.includes(id)) : ids; };
  if (typeof input.owner === "string" && input.owner.trim()) narrow((db.prepare("select id from sources where workspace_id = ? and lower(owner) = lower(?)").all(workspaceId, input.owner.trim()) as Array<{ id: string }>).map((row) => row.id));
  if (typeof input.collectionId === "string" && input.collectionId) narrow((db.prepare("select cs.source_id from collection_sources cs join collections c on c.id = cs.collection_id where c.id = ? and c.workspace_id = ?").all(input.collectionId, workspaceId) as Array<{ source_id: string }>).map((row) => row.source_id));
  const domains = (Array.isArray(input.domains) ? input.domains : typeof input.domains === "string" && input.domains ? [input.domains] : []).filter((domain): domain is string => typeof domain === "string" && DOMAINS.has(domain));
  const sinceDays = Number(input.sinceDays ?? 0);
  const updatedAfter = Number.isFinite(sinceDays) && sinceDays > 0 ? new Date(Date.now() - Math.min(sinceDays, 3650) * 86_400_000).toISOString().slice(0, 19).replace("T", " ") : undefined;
  return { ...(sourceIds ? { sourceIds: sourceIds.length ? sourceIds : NO_SOURCES } : {}), ...(domains.length ? { domains } : {}), ...(updatedAfter ? { updatedAfter } : {}) };
}
