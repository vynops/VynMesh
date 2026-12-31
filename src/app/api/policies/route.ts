import { NextResponse } from "next/server";
import { canManageSources, requireSession, type Session } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { accessibleSourceIds, canAccessSource, normalizeAccessRole, normalizeUnmaskRole, parseMaskedColumns } from "@/lib/governance";
import { normalizeAiPolicy } from "@/lib/mesh-store";
import { applyRetention } from "@/lib/retention";
import { encryptWebhookSecret, siemStatus, validateSyslogTarget, validateWebhookUrl } from "@/lib/siem";

export const runtime = "nodejs";

function policyState(session: Session) {
  const db = getDb();
  const allowed = new Set(accessibleSourceIds(db, session.workspaceId, session.role));
  const sources = (db.prepare("select id, name, kind, owner, access_role, masked_columns, unmask_role, ai_policy, retention_days, legal_hold from sources where workspace_id = ? and deleted_at is null order by name").all(session.workspaceId) as Array<{ id: string; name: string; kind: string; owner: string; access_role: string; masked_columns: string; unmask_role: string; ai_policy: string; retention_days: number; legal_hold: number }>)
    .filter((row) => allowed.has(row.id))
    .map((row) => ({ id: row.id, name: row.name, kind: row.kind, owner: row.owner ?? "", accessRole: normalizeAccessRole(row.access_role), maskedColumns: parseMaskedColumns(row.masked_columns), unmaskRole: normalizeUnmaskRole(row.unmask_role), aiPolicy: normalizeAiPolicy(row.ai_policy), retentionDays: row.retention_days ?? 0, legalHold: Boolean(row.legal_hold) }));
  const settings = db.prepare("select answer_retention_days, legal_hold from workspace_settings where workspace_id = ?").get(session.workspaceId) as { answer_retention_days: number; legal_hold: number } | undefined;
  const traces = db.prepare("select t.id, t.purpose, t.provider, t.model, t.prompt_version, t.status, t.latency_ms, t.error, t.investigation_id, t.created_at, u.email from ai_traces t left join users u on u.id = t.user_id where t.workspace_id = ? order by t.id desc limit 25").all(session.workspaceId);
  return { sources, workspace: { answerRetentionDays: settings?.answer_retention_days ?? 0, legalHold: Boolean(settings?.legal_hold) }, siem: siemStatus(db, session.workspaceId), traces };
}

export async function GET() {
  let session;
  try { session = await requireSession(); } catch { return NextResponse.json({ error: "Authentication required." }, { status: 401 }); }
  if (!canManageSources(session.role)) return NextResponse.json({ error: "Policies require an administrator role." }, { status: 403 });
  return NextResponse.json(policyState(session), { headers: { "Cache-Control": "no-store" } });
}

export async function POST(request: Request) {
  let session;
  try { session = await requireSession(); } catch { return NextResponse.json({ error: "Authentication required." }, { status: 401 }); }
  if (!canManageSources(session.role)) return NextResponse.json({ error: "Policies require an administrator role." }, { status: 403 });
  const body = await request.json().catch(() => ({})) as Record<string, unknown>;
  const db = getDb();
  const audit = (action: string, resourceType: string, resourceId: string, details: unknown) => db.prepare("insert into audit_events (workspace_id, user_id, action, resource_type, resource_id, details) values (?, ?, ?, ?, ?, ?)").run(session.workspaceId, session.userId, action, resourceType, resourceId, JSON.stringify(details));
  const days = (value: unknown) => Math.min(Math.max(Math.round(Number(value) || 0), 0), 36_500);
  try {
    if (body.action === "update-source" && typeof body.sourceId === "string") {
      const source = db.prepare("select access_role from sources where id = ? and workspace_id = ? and deleted_at is null").get(body.sourceId, session.workspaceId) as { access_role: string } | undefined;
      if (!source || !canAccessSource(session.role, source.access_role)) return NextResponse.json({ error: "Source not found." }, { status: 404 });
      const accessRole = normalizeAccessRole(body.accessRole);
      if (!canAccessSource(session.role, accessRole)) return NextResponse.json({ error: "You cannot restrict a source above your own role." }, { status: 403 });
      const policy = { owner: typeof body.owner === "string" ? body.owner.trim().slice(0, 120) : "", accessRole, maskedColumns: parseMaskedColumns(body.maskedColumns as string[] | string), unmaskRole: normalizeUnmaskRole(body.unmaskRole), aiPolicy: normalizeAiPolicy(body.aiPolicy), retentionDays: days(body.retentionDays), legalHold: Boolean(body.legalHold) };
      db.prepare("update sources set owner = ?, access_role = ?, masked_columns = ?, unmask_role = ?, ai_policy = ?, retention_days = ?, legal_hold = ? where id = ? and workspace_id = ?").run(policy.owner, policy.accessRole, JSON.stringify(policy.maskedColumns), policy.unmaskRole, policy.aiPolicy, policy.retentionDays, policy.legalHold ? 1 : 0, body.sourceId, session.workspaceId);
      audit("Source policy updated", "source", body.sourceId, policy);
    } else if (body.action === "update-workspace") {
      const policy = { answerRetentionDays: days(body.answerRetentionDays), legalHold: Boolean(body.legalHold) };
      db.prepare("insert into workspace_settings (workspace_id) values (?) on conflict(workspace_id) do nothing").run(session.workspaceId);
      db.prepare("update workspace_settings set answer_retention_days = ?, legal_hold = ? where workspace_id = ?").run(policy.answerRetentionDays, policy.legalHold ? 1 : 0, session.workspaceId);
      audit("Retention policy updated", "workspace", session.workspaceId, policy);
    } else if (body.action === "update-siem") {
      const webhookUrl = validateWebhookUrl(typeof body.webhookUrl === "string" ? body.webhookUrl.trim() : "");
      const syslog = validateSyslogTarget(typeof body.syslog === "string" ? body.syslog : "");
      const secret = typeof body.webhookSecret === "string" ? body.webhookSecret : "";
      db.prepare("insert into workspace_settings (workspace_id) values (?) on conflict(workspace_id) do nothing").run(session.workspaceId);
      const current = siemStatus(db, session.workspaceId);
      // Starting export for the first time begins at the newest event instead of replaying the whole history.
      const cursor = !current.webhookUrl && !current.syslog && (webhookUrl || syslog) && !body.replayHistory ? (db.prepare("select coalesce(max(id), 0) as id from audit_events where workspace_id = ?").get(session.workspaceId) as { id: number }).id : current.cursor;
      db.prepare("update workspace_settings set siem_webhook_url = ?, siem_syslog = ?, siem_cursor = ?, siem_last_error = null, siem_webhook_secret = case when ? then ? when ? then null else siem_webhook_secret end where workspace_id = ?").run(webhookUrl, syslog, cursor, secret ? 1 : 0, encryptWebhookSecret(secret), body.clearSecret ? 1 : 0, session.workspaceId);
      audit("Audit export updated", "workspace", session.workspaceId, { webhookUrl, syslog, secretChanged: Boolean(secret || body.clearSecret) });
    } else if (body.action === "run-retention") {
      const result = applyRetention(db, new Date(), session.workspaceId)[0];
      return NextResponse.json({ ...policyState(session), retention: result });
    } else {
      return NextResponse.json({ error: "Unknown action." }, { status: 400 });
    }
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "Could not save the policy." }, { status: 400 });
  }
  return NextResponse.json(policyState(session));
}
