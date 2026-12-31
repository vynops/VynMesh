import { getDb } from "@/lib/db";
import { workerStatus } from "@/lib/worker";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const db = getDb();
    db.prepare("select 1").get();
    const commit = process.env.VYNMESH_BUILD_COMMIT;
    if (!commit || !/^[a-f0-9]{40}$/.test(commit)) throw new Error("Release identity unavailable.");
    const jobs = db.prepare("select count(*) filter (where status = 'queued') as queued, count(*) filter (where status = 'running') as running, count(*) filter (where status = 'failed' and finished_at > datetime('now', '-1 day')) as failedLastDay, min(case when status = 'queued' then created_at end) as oldestQueued from sync_jobs").get() as { queued: number; running: number; failedLastDay: number; oldestQueued: string | null };
    const worker = workerStatus();
    const oldestQueuedSeconds = jobs.oldestQueued ? Math.max(0, Math.round((Date.now() - new Date(`${jobs.oldestQueued.replace(" ", "T")}Z`).getTime()) / 1000)) : 0;
    return Response.json({ status: "ok", commit, worker: { running: worker.started, lastTickAt: worker.lastTickAt ?? null }, jobs: { queued: jobs.queued, running: jobs.running, failedLastDay: jobs.failedLastDay, oldestQueuedSeconds } }, { headers: { "Cache-Control": "no-store" } });
  } catch {
    return Response.json({ status: "failed", error: "Database or release identity check failed." }, { status: 503 });
  }
}
