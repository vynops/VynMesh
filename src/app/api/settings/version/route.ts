import { requireSession } from "@/lib/auth";
import { recordAudit } from "@/lib/audit-store";
import { checkRateLimit } from "@/lib/rate-limit";
import { versionInfo } from "@/lib/version-info";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  let session;
  try { session = await requireSession(); }
  catch { return Response.json({ error: "Sign in required." }, { status: 401 }); }
  const refresh = new URL(request.url).searchParams.get("refresh") === "1";
  if (refresh && !await checkRateLimit(`version-check:${session.userId}`, 5, 60_000)) {
    return Response.json({ error: "Too many checks. Try again in a minute." }, { status: 429 });
  }
  const info = await versionInfo(refresh);
  if (refresh) await recordAudit(session.workspaceId, session.userId, "Version check run", "release", info.latest?.tag ?? null, { state: info.update.state }, request);
  return Response.json(info, { headers: { "Cache-Control": "no-store" } });
}
