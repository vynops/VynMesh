import { getDb, type Db } from "@/lib/db";
import { backfillChunks } from "@/lib/catalog-writer";
import { ConnectorError } from "@/lib/connector-limits";
import { embedPendingChunks, providerEmbedder } from "@/lib/embeddings";
import { ingestSource } from "@/lib/ingestion";
import { applyRetention } from "@/lib/retention";
import { forwardAuditEvents } from "@/lib/siem";
import { getEmbeddingRuntime } from "@/lib/settings-store";
import { claimNextJob, completeJob, enqueueDueSchedules, enqueueJob, failJob, pruneJobs, recoverInterruptedJobs, type SyncJob } from "@/lib/sync-jobs";

const TICK_MS = Number(process.env.VYNMESH_WORKER_TICK_MS ?? 2000);
type WorkerState = { started: boolean; busy: boolean; lastTickAt?: string; processed: number; lastError?: string };
const state: WorkerState = ((globalThis as { __vynmeshWorker?: WorkerState }).__vynmeshWorker ??= { started: false, busy: false, processed: 0 });

export function workerStatus() { return { ...state }; }

/** In-process job runner started from instrumentation. Job claiming is transactional, so multiple processes stay safe. */
export async function startSyncWorker() {
  if (state.started || process.env.VYNMESH_DISABLE_WORKER === "1") return;
  state.started = true;
  const db = await getDb();
  await recoverInterruptedJobs(db);
  await pruneJobs(db);
  const backfill = await backfillChunks(db);
  const workspaces = await db.all<{ id: string }>("select id from workspaces");
  for (const workspace of workspaces) if (await getEmbeddingRuntime(workspace.id)) await enqueueJob(db, { workspaceId: workspace.id, kind: "embed", requestedBy: "system" });
  if (backfill.records > 0) console.info(`[vynmesh] indexed ${backfill.records} existing records into ${backfill.chunks} chunks`);
  setInterval(() => { void tick(); }, TICK_MS).unref();
  void tick();
}

/** Runs queued jobs now instead of waiting for the next tick (used right after a user queues a sync). */
export function kickWorker() { if (state.started) setTimeout(() => { void tick(); }, 0); }

async function tick() {
  if (state.busy) return;
  state.busy = true;
  state.lastTickAt = new Date().toISOString();
  try {
    const db = await getDb();
    await enqueueDueSchedules(db);
    await runMaintenance(db);
    for (let job = await claimNextJob(db); job; job = await claimNextJob(db)) await runJob(job);
  } catch (error) {
    state.lastError = error instanceof Error ? error.message : String(error);
  } finally {
    state.busy = false;
  }
}

const RETENTION_EVERY_MS = 60 * 60_000;
const SIEM_EVERY_MS = 10_000;
const maintenance = { retentionAt: 0, siemAt: 0 };

async function runMaintenance(db: Db) {
  const now = Date.now();
  if (now - maintenance.retentionAt >= RETENTION_EVERY_MS) {
    maintenance.retentionAt = now;
    try { await applyRetention(db); } catch (error) { state.lastError = `Retention: ${error instanceof Error ? error.message : String(error)}`; }
  }
  if (now - maintenance.siemAt >= SIEM_EVERY_MS) {
    maintenance.siemAt = now;
    try { await forwardAuditEvents(db); } catch (error) { state.lastError = `Audit export: ${error instanceof Error ? error.message : String(error)}`; }
  }
}

async function runJob(job: SyncJob) {
  const db = await getDb();
  try {
    if (job.kind === "sync") {
      if (!job.source_id) throw new ConnectorError("Sync job has no source.", false);
      const exists = await db.get("select 1 from sources where id = ? and workspace_id = ? and deleted_at is null", [job.source_id, job.workspace_id]);
      if (!exists) { await completeJob(db, job.id, { skipped: "source deleted" }); return; }
      await completeJob(db, job.id, await ingestSource(job.workspace_id, job.requested_by ?? "system", job.source_id));
    } else {
      const runtime = await getEmbeddingRuntime(job.workspace_id);
      if (!runtime) { await completeJob(db, job.id, { skipped: "no embedding model configured" }); return; }
      const result = await embedPendingChunks(db, job.workspace_id, runtime.model, providerEmbedder(db, job.workspace_id, runtime));
      await completeJob(db, job.id, { ...result, model: runtime.model });
      if (result.remaining > 0 && result.embedded > 0) await enqueueJob(db, { workspaceId: job.workspace_id, kind: "embed", requestedBy: "system" });
    }
    state.processed++;
  } catch (error) {
    const message = error instanceof Error ? error.message : "Job failed.";
    // Sync reads already retry transient errors inside ingestion; only embedding jobs are re-queued here.
    await failJob(db, job, message, job.kind === "embed" && !(error instanceof ConnectorError && !error.retryable));
    state.lastError = message;
  }
}
