import type { Db } from "./sql/types.ts";

export type RetentionResult = { workspaceId: string; answersDeleted: number; recordsPurged: number; skippedForLegalHold: boolean };

/**
 * Answer retention deletes saved answers (and their evidence links and AI traces) older than N days.
 * Source retention purges records that were removed upstream more than N days ago, unless a kept answer cites them.
 * A workspace or source legal hold blocks all deletion. Raw lake snapshots are not pruned here.
 */
export async function applyRetention(db: Db, now = new Date(), onlyWorkspaceId?: string): Promise<RetentionResult[]> {
  const nowText = now.toISOString().slice(0, 19).replace("T", " ");
  const workspaces = await db.all<{ id: string; answer_days: number; legal_hold: number }>("select w.id, coalesce(s.answer_retention_days, 0) as answer_days, coalesce(s.legal_hold, 0) as legal_hold from workspaces w left join workspace_settings s on s.workspace_id = w.id");
  const results: RetentionResult[] = [];
  for (const workspace of workspaces.filter((item) => !onlyWorkspaceId || item.id === onlyWorkspaceId)) {
    if (workspace.legal_hold) { results.push({ workspaceId: workspace.id, answersDeleted: 0, recordsPurged: 0, skippedForLegalHold: true }); continue; }
    const result = await db.transaction(async () => {
      let answersDeleted = 0;
      if (workspace.answer_days > 0) {
        const cutoff = [nowText, `-${Math.floor(workspace.answer_days)} days`];
        const ids = (await db.all<{ id: string }>("select id from investigations where workspace_id = ? and created_at < datetime(?, ?)", [workspace.id, ...cutoff])).map((row) => row.id);
        const deleteEvidence = "delete from investigation_evidence where investigation_id = ?";
        const deleteTraces = "delete from ai_traces where investigation_id = ?";
        const deleteAnswer = "delete from investigations where id = ?";
        for (const id of ids) { await db.run(deleteEvidence, [id]); await db.run(deleteTraces, [id]); await db.run(deleteAnswer, [id]); }
        await db.run("delete from ai_traces where workspace_id = ? and investigation_id is null and created_at < datetime(?, ?)", [workspace.id, ...cutoff]);
        answersDeleted = ids.length;
      }
      let recordsPurged = 0;
      const sources = await db.all<{ id: string; retention_days: number }>("select id, retention_days from sources where workspace_id = ? and retention_days > 0 and legal_hold = 0", [workspace.id]);
      for (const source of sources) {
        const ids = (await db.all<{ id: string }>("select id from catalog_records where source_id = ? and removed_at is not null and removed_at < datetime(?, ?) and id not in (select record_id from investigation_evidence)", [source.id, nowText, `-${Math.floor(source.retention_days)} days`])).map((row) => row.id);
        for (const id of ids) {
          await db.run("delete from chunk_fts where record_id = ?", [id]);
          await db.run("delete from record_chunks where record_id = ?", [id]);
          await db.run("delete from catalog_fts where id = ?", [id]);
          await db.run("delete from catalog_records where id = ?", [id]);
        }
        recordsPurged += ids.length;
      }
      if (answersDeleted || recordsPurged) await db.run("insert into audit_events (workspace_id, user_id, action, resource_type, resource_id, details) values (?, null, ?, ?, ?, ?)", [workspace.id, "Retention applied", "workspace", workspace.id, JSON.stringify({ answersDeleted, recordsPurged })]);
      return { workspaceId: workspace.id, answersDeleted, recordsPurged, skippedForLegalHold: false };
    });
    results.push(result);
  }
  return results;
}
