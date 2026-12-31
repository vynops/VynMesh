import type Database from "better-sqlite3";

export type JobKind = "sync" | "embed";
export type JobStatus = "queued" | "running" | "succeeded" | "failed";
export type SyncJob = { id: number; workspace_id: string; source_id: string | null; kind: JobKind; status: JobStatus; attempts: number; requested_by: string | null; result: string | null; error: string | null; created_at: string; started_at: string | null; finished_at: string | null };

export const MAX_JOB_ATTEMPTS = 3;

/** Returns the existing active job instead of queueing a duplicate. */
export function enqueueJob(db: Database.Database, input: { workspaceId: string; sourceId?: string | null; kind: JobKind; requestedBy?: string | null }) {
  const active = db.prepare("select id from sync_jobs where workspace_id = ? and kind = ? and coalesce(source_id, '') = coalesce(?, '') and status in ('queued','running') order by id limit 1").get(input.workspaceId, input.kind, input.sourceId ?? null) as { id: number } | undefined;
  if (active) return { id: active.id, deduplicated: true };
  const { lastInsertRowid } = db.prepare("insert into sync_jobs (workspace_id, source_id, kind, requested_by) values (?, ?, ?, ?)").run(input.workspaceId, input.sourceId ?? null, input.kind, input.requestedBy ?? null);
  return { id: Number(lastInsertRowid), deduplicated: false };
}

/** Atomically claims the oldest queued job. Sync jobs run before embed jobs so fresh data is indexed first. */
export function claimNextJob(db: Database.Database): SyncJob | undefined {
  return db.transaction(() => {
    const job = db.prepare("select * from sync_jobs where status = 'queued' order by case kind when 'sync' then 0 else 1 end, id limit 1").get() as SyncJob | undefined;
    if (!job) return undefined;
    db.prepare("update sync_jobs set status = 'running', attempts = attempts + 1, started_at = datetime('now'), error = null where id = ?").run(job.id);
    return { ...job, status: "running" as const, attempts: job.attempts + 1 };
  }).immediate();
}

export function completeJob(db: Database.Database, id: number, result: unknown) {
  db.prepare("update sync_jobs set status = 'succeeded', result = ?, finished_at = datetime('now') where id = ?").run(JSON.stringify(result ?? {}), id);
}

/** Retryable failures go back to the queue until MAX_JOB_ATTEMPTS is reached. */
export function failJob(db: Database.Database, job: Pick<SyncJob, "id" | "attempts">, error: string, retryable: boolean) {
  const requeue = retryable && job.attempts < MAX_JOB_ATTEMPTS;
  db.prepare(`update sync_jobs set status = ?, error = ?, finished_at = ${requeue ? "null" : "datetime('now')"} where id = ?`).run(requeue ? "queued" : "failed", error, job.id);
  return requeue;
}

/** Jobs left running by a crashed/restarted process are re-queued at startup. */
export function recoverInterruptedJobs(db: Database.Database) {
  return db.prepare("update sync_jobs set status = 'queued', error = 'Interrupted by restart; retrying.' where status = 'running'").run().changes;
}

/** Queues sync jobs for sources whose schedule interval has elapsed. */
export function enqueueDueSchedules(db: Database.Database, now = new Date()) {
  const due = db.prepare(`select s.id, s.workspace_id, s.sync_interval_minutes, s.last_sync from sources s
    where s.sync_interval_minutes > 0 and s.deleted_at is null
      and not exists (select 1 from sync_jobs j where j.source_id = s.id and j.kind = 'sync' and j.status in ('queued','running'))`).all() as Array<{ id: string; workspace_id: string; sync_interval_minutes: number; last_sync: string | null }>;
  let queued = 0;
  for (const source of due) {
    const last = source.last_sync ? new Date(`${source.last_sync.replace(" ", "T")}Z`).getTime() : 0;
    const lastAttempt = db.prepare("select max(created_at) as at from sync_jobs where source_id = ? and kind = 'sync'").get(source.id) as { at: string | null };
    const attempted = lastAttempt.at ? new Date(`${lastAttempt.at.replace(" ", "T")}Z`).getTime() : 0;
    if (now.getTime() - Math.max(last, attempted) < source.sync_interval_minutes * 60_000) continue;
    enqueueJob(db, { workspaceId: source.workspace_id, sourceId: source.id, kind: "sync", requestedBy: "scheduler" });
    queued++;
  }
  return queued;
}

export function latestJobsBySource(db: Database.Database, workspaceId: string) {
  const rows = db.prepare(`select j.* from sync_jobs j join (select source_id, max(id) as id from sync_jobs where workspace_id = ? and kind = 'sync' and source_id is not null group by source_id) latest on latest.id = j.id`).all(workspaceId) as SyncJob[];
  return new Map(rows.map((row) => [row.source_id!, row]));
}

export function pruneJobs(db: Database.Database, keepDays = 30) {
  return db.prepare("delete from sync_jobs where status in ('succeeded','failed') and finished_at < datetime('now', ?)").run(`-${keepDays} days`).changes;
}
