import { NextResponse } from "next/server";
import { canManageSources, requireSession, type Session } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { accessibleSourceIds, canAccessSource, normalizeAccessRole, normalizeUnmaskRole, parseMaskedColumns } from "@/lib/governance";
import { normalizeAiPolicy } from "@/lib/mesh-store";
import { applyRetention } from "@/lib/retention";
import { encryptWebhookSecret, siemStatus, validateSyslogTarget, validateWebhookUrl } from "@/lib/siem";

export const runtime = "nodejs";

async function policyState(session: Session) {
  const db = await getDb();
  const allowed = new Set(await accessibleSourceIds(db, session.workspaceId, session.role));
  const sources = (await db.all<{ id: string; name: string; kind: string; owner: string; access_role: string; masked_columns: string; unmask_role: string; ai_policy: string; retention_days: number; legal_hold: number }>("select id, name, kind, owner, access_role, masked_columns, unmask_role, ai_policy, retention_days, legal_hold from sources where workspace_id = ? and deleted_at is null order by name", [session.workspaceId]))
    .filter((row) => allowed.has(row.id))
    .map((row) => ({ id: row.id, name: row.name, kind: row.kind, owner: row.owner ?? "", accessRole: normalizeAccessRole(row.access_role), maskedColumns: parseMaskedColumns(row.masked_columns), unmaskRole: normalizeUnmaskRole(row.unmask_role), aiPolicy: normalizeAiPolicy(row.ai_policy), retentionDays: row.retention_days ?? 0, legalHold: Boolean(row.legal_hold) }));
  const settings = await db.get<{ answer_retention_days: number; legal_hold: number }>("select answer_retention_days, legal_hold from workspace_settings where workspace_id = ?", [session.workspaceId]);
  const traces = await db.all("select t.id, t.purpose, t.provider, t.model, t.prompt_version, t.status, t.latency_ms, t.error, t.investigation_id, t.created_at, u.email from ai_traces t left join users u on u.id = t.user_id where t.workspace_id = ? order by t.id desc limit 25", [session.workspaceId]);
  return { sources, workspace: { answerRetentionDays: settings?.answer_retention_days ?? 0, legalHold: Boolean(settings?.legal_hold) }, siem: await siemStatus(db, session.workspaceId), traces };
}

export async function GET() {
  let session;
  try { session = await requireSession(); } catch { return NextResponse.json({ error: "Authentication required." }, { status: 401 }); }
  if (!canManageSources(session.role)) return NextResponse.json({ error: "Policies require an administrator role." }, { status: 403 });
  return NextResponse.json(await policyState(session), { headers: { "Cache-Control": "no-store" } });
}

export async function POST(request: Request) {
  let session;
  try { session = await requireSession(); } catch { return NextResponse.json({ error: "Authentication required." }, { status: 401 }); }
  if (!canManageSources(session.role)) return NextResponse.json({ error: "Policies require an administrator role." }, { status: 403 });
  const body = await request.json().catch(() => ({})) as Record<string, unknown>;
  const db = await getDb();
  const audit = async (action: string, resourceType: string, resourceId: string, details: unknown) => await db.run("insert into audit_events (workspace_id, user_id, action, resource_type, resource_id, details) values (?, ?, ?, ?, ?, ?)", [session.workspaceId, session.userId, action, resourceType, resourceId, JSON.stringify(details)]);
  const days = (value: unknown) => Math.min(Math.max(Math.round(Number(value) || 0), 0), 36_500);
  try {
    if (body.action === "update-source" && typeof body.sourceId === "string") {
      const source = await db.get<{ access_role: string }>("select access_role from sources where id = ? and workspace_id = ? and deleted_at is null", [body.sourceId, session.workspaceId]);
      if (!source || !canAccessSource(session.role, source.access_role)) return NextResponse.json({ error: "Source not found." }, { status: 404 });
      const accessRole = normalizeAccessRole(body.accessRole);
      if (!canAccessSource(session.role, accessRole)) return NextResponse.json({ error: "You cannot restrict a source above your own role." }, { status: 403 });
      const policy = { owner: typeof body.owner === "string" ? body.owner.trim().slice(0, 120) : "", accessRole, maskedColumns: parseMaskedColumns(body.maskedColumns as string[] | string), unmaskRole: normalizeUnmaskRole(body.unmaskRole), aiPolicy: normalizeAiPolicy(body.aiPolicy), retentionDays: days(body.retentionDays), legalHold: Boolean(body.legalHold) };
      await db.run("update sources set owner = ?, access_role = ?, masked_columns = ?, unmask_role = ?, ai_policy = ?, retention_days = ?, legal_hold = ? where id = ? and workspace_id = ?", [policy.owner, policy.accessRole, JSON.stringify(policy.maskedColumns), policy.unmaskRole, policy.aiPolicy, policy.retentionDays, policy.legalHold ? 1 : 0, body.sourceId, session.workspaceId]);
      await audit("Source policy updated", "source", body.sourceId, policy);
    } else if (body.action === "update-workspace") {
      const policy = { answerRetentionDays: days(body.answerRetentionDays), legalHold: Boolean(body.legalHold) };
      await db.run("insert into workspace_settings (workspace_id) values (?) on conflict(workspace_id) do nothing", [session.workspaceId]);
      await db.run("update workspace_settings set answer_retention_days = ?, legal_hold = ? where workspace_id = ?", [policy.answerRetentionDays, policy.legalHold ? 1 : 0, session.workspaceId]);
      await audit("Retention policy updated", "workspace", session.workspaceId, policy);
    } else if (body.action === "update-siem") {
      const webhookUrl = validateWebhookUrl(typeof body.webhookUrl === "string" ? body.webhookUrl.trim() : "");
      const syslog = validateSyslogTarget(typeof body.syslog === "string" ? body.syslog : "");
      const secret = typeof body.webhookSecret === "string" ? body.webhookSecret : "";
      await db.run("insert into workspace_settings (workspace_id) values (?) on conflict(workspace_id) do nothing", [session.workspaceId]);
      const current = await siemStatus(db, session.workspaceId);
      // Starting export for the first time begins at the newest event instead of replaying the whole history.
      const cursor = !current.webhookUrl && !current.syslog && (webhookUrl || syslog) && !body.replayHistory ? (await db.get<{ id: number }>("select coalesce(max(id), 0) as id from audit_events where workspace_id = ?", [session.workspaceId]))!.id : current.cursor;
      await db.run("update workspace_settings set siem_webhook_url = ?, siem_syslog = ?, siem_cursor = ?, siem_last_error = null, siem_webhook_secret = case when ? then ? when ? then null else siem_webhook_secret end where workspace_id = ?", [webhookUrl, syslog, cursor, secret ? 1 : 0, encryptWebhookSecret(secret), body.clearSecret ? 1 : 0, session.workspaceId]);
      await audit("Audit export updated", "workspace", session.workspaceId, { webhookUrl, syslog, secretChanged: Boolean(secret || body.clearSecret) });
    } else if (body.action === "run-retention") {
      const result = (await applyRetention(db, new Date(), session.workspaceId))[0];
      return NextResponse.json({ ...await policyState(session), retention: result });
    } else {
      return NextResponse.json({ error: "Unknown action." }, { status: 400 });
    }
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "Could not save the policy." }, { status: 400 });
  }
  return NextResponse.json(await policyState(session));
}
