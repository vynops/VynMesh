import type Database from "better-sqlite3";
import { canAccessSource, canUnmask, isRecordVisible, recordPrincipals } from "./governance.ts";
import { decryptConfig } from "./secrets.ts";

const MAX_REVEAL_CHARS = 4000;

export type RevealRequest = { workspaceId: string; userId: string; role: string; email?: string; recordId: string; reason: string };
export class RevealError extends Error { readonly status: number; constructor(message: string, status: number) { super(message); this.status = status; } }

/** Decrypts a record's pre-masking content for roles at or above the source's unmask role; every reveal is audited with its reason. */
export function revealMaskedRecord(db: Database.Database, request: RevealRequest) {
  const reason = request.reason.trim();
  if (reason.length < 5) throw new RevealError("Give a reason of at least 5 characters.", 400);
  const row = db.prepare("select r.id, r.source_id, r.masked_original, r.allowed_principals, s.access_role, s.unmask_role from catalog_records r join sources s on s.id = r.source_id where r.id = ? and r.workspace_id = ? and r.removed_at is null and s.deleted_at is null").get(request.recordId, request.workspaceId) as { id: string; source_id: string; masked_original: string | null; allowed_principals: string | null; access_role: string; unmask_role: string | null } | undefined;
  if (!row || !canAccessSource(request.role, row.access_role) || !isRecordVisible(row.allowed_principals, recordPrincipals(request.role, request.email))) throw new RevealError("Record not found.", 404);
  if (!canUnmask(request.role, row.unmask_role ?? "none")) throw new RevealError("Your role cannot reveal masked values for this source.", 403);
  if (!row.masked_original) throw new RevealError("This record has no masked values to reveal.", 404);
  const original = decryptConfig(row.masked_original);
  db.prepare("insert into audit_events (workspace_id, user_id, action, resource_type, resource_id, details) values (?, ?, ?, ?, ?, ?)").run(request.workspaceId, request.userId, "Masked values revealed", "record", row.id, JSON.stringify({ sourceId: row.source_id, reason: reason.slice(0, 500) }));
  const content = original.content ?? "";
  return { recordId: row.id, title: original.title ?? "", content: content.length > MAX_REVEAL_CHARS ? `${content.slice(0, MAX_REVEAL_CHARS)}…` : content, truncated: content.length > MAX_REVEAL_CHARS };
}
