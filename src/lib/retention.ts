import type Database from "better-sqlite3";

export type RetentionResult = { workspaceId: string; answersDeleted: number; recordsPurged: number; skippedForLegalHold: boolean };

/**
 * Answer retention deletes saved answers (and their evidence links and AI traces) older than N days.
 * Source retention purges records that were removed upstream more than N days ago, unless a kept answer cites them.
 * A workspace or source legal hold blocks all deletion. Raw lake snapshots are not pruned here.
 */
export function applyRetention(db: Database.Database, now = new Date(), onlyWorkspaceId?: string): RetentionResult[] {
  const nowText = now.toISOString().slice(0, 19).replace("T", " ");
  const workspaces = db.prepare("select w.id, coalesce(s.answer_retention_days, 0) as answer_days, coalesce(s.legal_hold, 0) as legal_hold from workspaces w left join workspace_settings s on s.workspace_id = w.id").all() as Array<{ id: string; answer_days: number; legal_hold: number }>;
  const results: RetentionResult[] = [];
  for (const workspace of workspaces.filter((item) => !onlyWorkspaceId || item.id === onlyWorkspaceId)) {
    if (workspace.legal_hold) { results.push({ workspaceId: workspace.id, answersDeleted: 0, recordsPurged: 0, skippedForLegalHold: true }); continue; }
    const result = db.transaction(() => {
      let answersDeleted = 0;
      if (workspace.answer_days > 0) {
        const cutoff = [nowText, `-${Math.floor(workspace.answer_days)} days`];
        const ids = (db.prepare("select id from investigations where workspace_id = ? and created_at < datetime(?, ?)").all(workspace.id, ...cutoff) as Array<{ id: string }>).map((row) => row.id);
        const deleteEvidence = db.prepare("delete from investigation_evidence where investigation_id = ?");
        const deleteTraces = db.prepare("delete from ai_traces where investigation_id = ?");
        const deleteAnswer = db.prepare("delete from investigations where id = ?");
        for (const id of ids) { deleteEvidence.run(id); deleteTraces.run(id); deleteAnswer.run(id); }
        db.prepare("delete from ai_traces where workspace_id = ? and investigation_id is null and created_at < datetime(?, ?)").run(workspace.id, ...cutoff);
        answersDeleted = ids.length;
      }
      let recordsPurged = 0;
      const sources = db.prepare("select id, retention_days from sources where workspace_id = ? and retention_days > 0 and legal_hold = 0").all(workspace.id) as Array<{ id: string; retention_days: number }>;
      for (const source of sources) {
        const ids = (db.prepare("select id from catalog_records where source_id = ? and removed_at is not null and removed_at < datetime(?, ?) and id not in (select record_id from investigation_evidence)").all(source.id, nowText, `-${Math.floor(source.retention_days)} days`) as Array<{ id: string }>).map((row) => row.id);
        for (const id of ids) {
          db.prepare("delete from chunk_fts where record_id = ?").run(id);
          db.prepare("delete from record_chunks where record_id = ?").run(id);
          db.prepare("delete from catalog_fts where id = ?").run(id);
          db.prepare("delete from catalog_records where id = ?").run(id);
        }
        recordsPurged += ids.length;
      }
      if (answersDeleted || recordsPurged) db.prepare("insert into audit_events (workspace_id, user_id, action, resource_type, resource_id, details) values (?, null, ?, ?, ?, ?)").run(workspace.id, "Retention applied", "workspace", workspace.id, JSON.stringify({ answersDeleted, recordsPurged }));
      return { workspaceId: workspace.id, answersDeleted, recordsPurged, skippedForLegalHold: false };
    })();
    results.push(result);
  }
  return results;
}
