import type { Db } from "./sql/types.ts";

export type JobKind = "sync" | "embed";
export type JobStatus = "queued" | "running" | "succeeded" | "failed";
export type SyncJob = { id: number; workspace_id: string; source_id: string | null; kind: JobKind; status: JobStatus; attempts: number; requested_by: string | null; result: string | null; error: string | null; created_at: string; started_at: string | null; finished_at: string | null };

export const MAX_JOB_ATTEMPTS = 3;

/** Returns the existing active job instead of queueing a duplicate. */
export async function enqueueJob(db: Db, input: { workspaceId: string; sourceId?: string | null; kind: JobKind; requestedBy?: string | null }) {
  const active = await db.get<{ id: number }>("select id from sync_jobs where workspace_id = ? and kind = ? and coalesce(source_id, '') = coalesce(?, '') and status in ('queued','running') order by id limit 1", [input.workspaceId, input.kind, input.sourceId ?? null]);
  if (active) return { id: active.id, deduplicated: true };
  const row = await db.get<{ id: number }>("insert into sync_jobs (workspace_id, source_id, kind, requested_by) values (?, ?, ?, ?) returning id", [input.workspaceId, input.sourceId ?? null, input.kind, input.requestedBy ?? null]);
  return { id: Number(row!.id), deduplicated: false };
}

/** Atomically claims the oldest queued job. Sync jobs run before embed jobs so fresh data is indexed first. */
export async function claimNextJob(db: Db): Promise<SyncJob | undefined> {
  return db.transaction(async () => {
    const job = await db.get<SyncJob>("select * from sync_jobs where status = 'queued' order by case kind when 'sync' then 0 else 1 end, id limit 1");
    if (!job) return undefined;
    await db.run("update sync_jobs set status = 'running', attempts = attempts + 1, started_at = datetime('now'), error = null where id = ?", [job.id]);
    return { ...job, status: "running" as const, attempts: job.attempts + 1 };
  });
}

export async function completeJob(db: Db, id: number, result: unknown) {
  await db.run("update sync_jobs set status = 'succeeded', result = ?, finished_at = datetime('now') where id = ?", [JSON.stringify(result ?? {}), id]);
}

/** Retryable failures go back to the queue until MAX_JOB_ATTEMPTS is reached. */
export async function failJob(db: Db, job: Pick<SyncJob, "id" | "attempts">, error: string, retryable: boolean) {
  const requeue = retryable && job.attempts < MAX_JOB_ATTEMPTS;
  await db.run(`update sync_jobs set status = ?, error = ?, finished_at = ${requeue ? "null" : "datetime('now')"} where id = ?`, [requeue ? "queued" : "failed", error, job.id]);
  return requeue;
}

/** Jobs left running by a crashed/restarted process are re-queued at startup. */
export async function recoverInterruptedJobs(db: Db) {
  return (await db.run("update sync_jobs set status = 'queued', error = 'Interrupted by restart; retrying.' where status = 'running'")).changes;
}

/** Queues sync jobs for sources whose schedule interval has elapsed. */
export async function enqueueDueSchedules(db: Db, now = new Date()) {
  const due = await db.all<{ id: string; workspace_id: string; sync_interval_minutes: number; last_sync: string | null }>(`select s.id, s.workspace_id, s.sync_interval_minutes, s.last_sync from sources s
    where s.sync_interval_minutes > 0 and s.deleted_at is null
      and not exists (select 1 from sync_jobs j where j.source_id = s.id and j.kind = 'sync' and j.status in ('queued','running'))`);
  let queued = 0;
  for (const source of due) {
    const last = source.last_sync ? new Date(`${source.last_sync.replace(" ", "T")}Z`).getTime() : 0;
    const lastAttempt = (await db.get<{ at: string | null }>("select max(created_at) as at from sync_jobs where source_id = ? and kind = 'sync'", [source.id]))!;
    const attempted = lastAttempt.at ? new Date(`${lastAttempt.at.replace(" ", "T")}Z`).getTime() : 0;
    if (now.getTime() - Math.max(last, attempted) < source.sync_interval_minutes * 60_000) continue;
    await enqueueJob(db, { workspaceId: source.workspace_id, sourceId: source.id, kind: "sync", requestedBy: "scheduler" });
    queued++;
  }
  return queued;
}

export async function latestJobsBySource(db: Db, workspaceId: string) {
  const rows = await db.all<SyncJob>(`select j.* from sync_jobs j join (select source_id, max(id) as id from sync_jobs where workspace_id = ? and kind = 'sync' and source_id is not null group by source_id) latest on latest.id = j.id`, [workspaceId]);
  return new Map(rows.map((row) => [row.source_id!, row]));
}

export async function pruneJobs(db: Db, keepDays = 30) {
  return (await db.run("delete from sync_jobs where status in ('succeeded','failed') and finished_at < datetime('now', ?)", [`-${keepDays} days`])).changes;
}
