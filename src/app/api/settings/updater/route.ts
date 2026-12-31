import { promises as fs } from "node:fs";
import path from "node:path";
import { authenticate, canManageSources, getCurrentUser, requireSession } from "@/lib/auth";
import { recordAudit } from "@/lib/audit-store";
import { checkRateLimit } from "@/lib/rate-limit";
import { approveCandidate, authorizeApprover, checkLatest, getJob, installationBlock, installed, loadConfig, readLimitedText } from "@/lib/updater-core";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function administrator() {
  const session = await requireSession();
  if (!canManageSources(session.role)) throw new Error("Updates require an administrator role.");
  return session;
}
export async function GET() {
  let session;
  try { session = await administrator(); }
  catch { return Response.json({ error: "Administrator authentication required." }, { status: 403 }); }
  try {
    const config = await loadConfig();
    if (!config) {
      // Approver grants live in the app database, so report them even before the updater is configured.
      let approver: "owner" | "admin" | null = null;
      try { approver = await authorizeApprover({ root: process.cwd(), approverUserIds: [] }, session.userId, session.workspaceId); } catch { approver = null; }
      return Response.json({ enabled: false, installed: null, approver, error: "Updater is not configured. Installed release and latest release are unknown." }, { headers: { "Cache-Control": "no-store" } });
    }
    const { manifest } = await installed(config);
    const job = await getJob(config);
    const inRecovery = job && !["verified", "failed", "approved", "installed", "rolled_back"].includes(job.phase);
    let locked = false;
    try { await fs.lstat(path.join(config.stateDir, "lock")); locked = true; }
    catch (error) { if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error; }
    let check = null;
    try { check = JSON.parse(await fs.readFile(path.join(config.stateDir, "check.json"), "utf8")); }
    catch (error) { if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error; }
    let approver: "owner" | "admin" | null = null;
    try { approver = await authorizeApprover(config, session.userId, session.workspaceId); } catch { approver = null; }
    return Response.json({
      enabled: !installationBlock(config), disabledReason: installationBlock(config),
      installed: inRecovery ? null : { version: manifest.version, commit: manifest.commit, publishedAt: manifest.publishedAt },
      error: inRecovery ? "Installation is in progress or interrupted. The active installed release is not yet confirmed." : undefined,
      job, check, locked, approver,
    }, { headers: { "Cache-Control": "no-store" } });
  } catch {
    return Response.json({ error: "Updater configuration, trusted baseline or durable status could not be read. Installed/latest release is unknown.", installed: null, enabled: false }, { status: 503 });
  }
}
export async function POST(request: Request) {
  let session;
  try { session = await administrator(); }
  catch { return Response.json({ error: "Administrator authentication required." }, { status: 403 }); }
  try {
    const config = await loadConfig();
    if (!config) return Response.json({ error: "Updater is not configured." }, { status: 409 });
    if (request.headers.get("origin") !== config.appOrigin) {
      return Response.json({ error: "Update requests must match the operator-configured application origin." }, { status: 403 });
    }
    if (Number(request.headers.get("content-length")) > 2048) return Response.json({ error: "Update request is too large." }, { status: 413 });
    const body: unknown = JSON.parse(await readLimitedText(request, 2048));
    if (typeof body !== "object" || body === null || !("action" in body)) {
      return Response.json({ error: "An update action is required." }, { status: 400 });
    }
    if (body.action === "verify") {
      const result = await checkLatest(config);
      await recordAudit(session.workspaceId, session.userId, "Update check run", "release", null, {}, request);
      return Response.json(result);
    }
    if (body.action === "approve" && "id" in body && typeof body.id === "string" &&
      "approval" in body && body.approval === "INSTALL THIS RELEASE") {
      if (!await checkRateLimit(`update-approval:${session.userId}`, 5, 60_000)) {
        return Response.json({ error: "Too many approval attempts. Try again later." }, { status: 429 });
      }
      try { await authorizeApprover(config, session.userId, session.workspaceId); }
      catch (error) { return Response.json({ error: error instanceof Error ? error.message : "Not authorized to approve host updates." }, { status: 403 }); }
      const current = await getCurrentUser();
      const confirmed = "password" in body && typeof body.password === "string" ? await authenticate(current.email, body.password) : null;
      if (!confirmed || confirmed.userId !== session.userId || confirmed.mustChangePassword) {
        return Response.json({ error: "Confirm your current local administrator password to approve installation." }, { status: 403 });
      }
      const approved = await approveCandidate(config, body.id, session.userId, session.workspaceId);
      await recordAudit(session.workspaceId, session.userId, "Update installation approved", "release", body.id, { as: approved.approvedRole }, request);
      return Response.json(approved);
    }
    return Response.json({ error: "Explicit approval of a verified release is required." }, { status: 400 });
  } catch (error) {
    return Response.json({ error: error instanceof Error ? error.message : "Update operation failed." }, { status: 409 });
  }
}
