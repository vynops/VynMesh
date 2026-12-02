import { getDb } from "@/lib/db";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  try {
    getDb().prepare("select 1").get();
    const commit = process.env.VYNMESH_BUILD_COMMIT;
    if (!commit || !/^[a-f0-9]{40}$/.test(commit)) throw new Error("Release identity unavailable.");
    return Response.json({ status: "ok", commit }, { headers: { "Cache-Control": "no-store" } });
  } catch {
    return Response.json({ status: "failed", error: "Database or release identity check failed." }, { status: 503 });
  }
}
