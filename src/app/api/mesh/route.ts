import { mkdirSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";
import { NextResponse } from "next/server";
import { canManageSources, canWrite, requireSession, type Session } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { canAccessSource, normalizeAccessRole, normalizeUnmaskRole, parseMaskedColumns } from "@/lib/governance";
import { RevealError, revealMaskedRecord } from "@/lib/unmask";
import { SESSION_COOKIE, createSessionToken, sessionCookieOptions } from "@/lib/session-token";
import { sourcesRoot } from "@/lib/connectors";
import { ingestSource, testConnectorConfiguration, testSourceConnection } from "@/lib/ingestion";
import { addSource, createInvestigation, deleteSource, getMeshState, setSourceSchedule, updateSource } from "@/lib/mesh-store";
import { answerQuestion } from "@/lib/model";
import { enqueueJob } from "@/lib/sync-jobs";
import { kickWorker, workerStatus } from "@/lib/worker";
import { ensureSampleSources } from "@/lib/sample-data";
import { checkRateLimit, clientKey } from "@/lib/rate-limit";
import type { ConnectorKind } from "@/lib/connector-adapters";

export const runtime = "nodejs";

export async function GET() {
  try {
    const { session, demo } = await getSession();
    await bootstrapDemoData(session.workspaceId, session.userId);
    const response = NextResponse.json(await getMeshState(session.workspaceId, session.role, session.email));
    if (demo) setDemoCookie(response);
    return response;
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "Could not load data center." }, { status: 401 });
  }
}

export async function POST(request: Request) {
  if (!checkRateLimit(`mesh:${clientKey(request)}`, 60, 60_000)) return NextResponse.json({ error: "Too many requests. Please wait a moment." }, { status: 429 });
  let session: Session;
  try { session = (await getSession()).session; } catch (error) { return NextResponse.json({ error: error instanceof Error ? error.message : "Authentication required." }, { status: 401 }); }
  const body = await request.json() as { action?: string; name?: string; kind?: ConnectorKind; question?: string; sourceId?: string; locator?: string; config?: Record<string, string> | string; syncIntervalMinutes?: number; sourceIds?: string[]; sinceDays?: number; accessRole?: string; maskedColumns?: string[] | string; unmaskRole?: string; description?: string; recordId?: string; reason?: string };
  const governance = { accessRole: body.accessRole === undefined ? undefined : normalizeAccessRole(body.accessRole), maskedColumns: body.maskedColumns === undefined ? undefined : parseMaskedColumns(body.maskedColumns), unmaskRole: body.unmaskRole === undefined ? undefined : normalizeUnmaskRole(body.unmaskRole) };
  if (governance.accessRole && !canAccessSource(session.role, governance.accessRole)) return NextResponse.json({ error: "You cannot restrict a source above your own role." }, { status: 403 });
  if (typeof body.sourceId === "string" && body.sourceId.trim()) {
    const target = getDb().prepare("select access_role from sources where id = ? and workspace_id = ?").get(body.sourceId.trim(), session.workspaceId) as { access_role: string } | undefined;
    if (target && !canAccessSource(session.role, target.access_role)) return NextResponse.json({ error: "Source not found." }, { status: 404 });
  }

  if (body.action === "add-source") {
    if (!canManageSources(session.role)) return NextResponse.json({ error: "Source management requires an administrator role." }, { status: 403 });
    if (!body.name?.trim()) return NextResponse.json({ error: "Name is required." }, { status: 400 });
    const supportedKinds: ConnectorKind[] = ["file", "sqlite", "json", "document", "postgres", "s3", "rest", "sharepoint", "onedrive", "snowflake"];
    const kind = body.kind && supportedKinds.includes(body.kind) ? body.kind : "json";
    const config = typeof body.config === "string" ? parseConfig(body.config) : body.config;
    if (["postgres", "s3", "rest", "sharepoint", "onedrive", "snowflake"].includes(kind) && !config) return NextResponse.json({ error: `${kind} source configuration is required.` }, { status: 400 });
    const slug = body.name.trim().toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || `source-${Date.now()}`;
    const locator = body.locator ?? (["json", "document"].includes(kind) ? provisionCustomSource(kind as "json" | "document", slug) : "");
    await addSource(session.workspaceId, session.userId, { name: body.name.trim(), kind, locator, secretConfig: config, syncIntervalMinutes: body.syncIntervalMinutes, ...governance });
    return NextResponse.json(await getMeshState(session.workspaceId, session.role, session.email));
  }

  if (body.action === "ingest-source") {
    if (!canManageSources(session.role)) return NextResponse.json({ error: "Ingestion requires an administrator role." }, { status: 403 });
    if (!body.sourceId?.trim()) return NextResponse.json({ error: "sourceId is required." }, { status: 400 });
    const sourceId = body.sourceId.trim();
    const exists = getDb().prepare("select 1 from sources where id = ? and workspace_id = ? and deleted_at is null").get(sourceId, session.workspaceId);
    if (!exists) return NextResponse.json({ error: "Source not found in this workspace." }, { status: 404 });
    if (workerStatus().started) {
      enqueueJob(getDb(), { workspaceId: session.workspaceId, sourceId, kind: "sync", requestedBy: session.userId });
      kickWorker();
    } else {
      try { await ingestSource(session.workspaceId, session.userId, sourceId); }
      catch (error) { return NextResponse.json({ error: error instanceof Error ? error.message : "Ingestion failed." }, { status: 400 }); }
    }
    return NextResponse.json(await getMeshState(session.workspaceId, session.role, session.email));
  }

  if (body.action === "set-schedule") {
    if (!canManageSources(session.role)) return NextResponse.json({ error: "Scheduling requires an administrator role." }, { status: 403 });
    if (!body.sourceId?.trim()) return NextResponse.json({ error: "sourceId is required." }, { status: 400 });
    try { setSourceSchedule(session.workspaceId, session.userId, body.sourceId.trim(), Number(body.syncIntervalMinutes ?? 0)); }
    catch (error) { return NextResponse.json({ error: error instanceof Error ? error.message : "Could not update schedule." }, { status: 400 }); }
    return NextResponse.json(await getMeshState(session.workspaceId, session.role, session.email));
  }

  if (body.action === "test-source") {
    if (!canManageSources(session.role)) return NextResponse.json({ error: "Connection testing requires an administrator role." }, { status: 403 });
    if (!body.sourceId?.trim()) return NextResponse.json({ error: "sourceId is required." }, { status: 400 });
    try {
      const result = await testSourceConnection(session.workspaceId, body.sourceId.trim());
      return NextResponse.json({ ok: true, ...result });
    } catch (error) {
      getDb().prepare("update sources set status = 'attention' where id = ? and workspace_id = ?").run(body.sourceId.trim(), session.workspaceId);
      return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : "Connection test failed." }, { status: 400 });
    }
  }

  if (body.action === "test-source-config") {
    if (!canManageSources(session.role)) return NextResponse.json({ error: "Connection testing requires an administrator role." }, { status: 403 });
    if (!body.kind) return NextResponse.json({ error: "Source type is required." }, { status: 400 });
    const config = typeof body.config === "string" ? parseConfig(body.config) : body.config;
    try {
      const result = await testConnectorConfiguration(body.kind, body.locator ?? "", config ?? {});
      return NextResponse.json({ ok: true, ...result });
    } catch (error) {
      return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : "Connection test failed." }, { status: 400 });
    }
  }

  if (body.action === "update-source") {
    if (!canManageSources(session.role)) return NextResponse.json({ error: "Source editing requires an administrator role." }, { status: 403 });
    if (!body.sourceId?.trim() || !body.name?.trim() || !body.kind) return NextResponse.json({ error: "Source id, name, and kind are required." }, { status: 400 });
    const supportedKinds: ConnectorKind[] = ["file", "sqlite", "json", "document", "postgres", "s3", "rest", "sharepoint", "onedrive", "snowflake"];
    if (!supportedKinds.includes(body.kind)) return NextResponse.json({ error: "Unsupported source type." }, { status: 400 });
    const config = typeof body.config === "string" ? parseConfig(body.config) : body.config;
    updateSource(session.workspaceId, session.userId, body.sourceId.trim(), { name: body.name.trim(), kind: body.kind, locator: body.locator, secretConfig: config, syncIntervalMinutes: body.syncIntervalMinutes, ...governance });
    return NextResponse.json(await getMeshState(session.workspaceId, session.role, session.email));
  }

  if (body.action === "delete-source") {
    if (!canManageSources(session.role)) return NextResponse.json({ error: "Source deletion requires an administrator role." }, { status: 403 });
    if (!body.sourceId?.trim()) return NextResponse.json({ error: "sourceId is required." }, { status: 400 });
    deleteSource(session.workspaceId, session.userId, body.sourceId.trim());
    return NextResponse.json(await getMeshState(session.workspaceId, session.role, session.email));
  }

  if (body.action === "investigate") {
    if (!canWrite(session.role)) return NextResponse.json({ error: "Investigation requires workspace access." }, { status: 403 });
    if (!body.question?.trim()) return NextResponse.json({ error: "A question is required." }, { status: 400 });
    const question = body.question.trim();
    if (question.length > 2000) return NextResponse.json({ error: "Questions are limited to 2000 characters." }, { status: 400 });
    const sourceIds = Array.isArray(body.sourceIds) ? body.sourceIds.filter((id) => typeof id === "string" && id.trim()).slice(0, 50) : undefined;
    const sinceDays = Number(body.sinceDays);
    const updatedAfter = Number.isFinite(sinceDays) && sinceDays > 0 ? new Date(Date.now() - Math.min(sinceDays, 3650) * 86_400_000).toISOString().slice(0, 19).replace("T", " ") : undefined;
    const grounded = await answerQuestion(session.workspaceId, question, { sourceIds: sourceIds?.length ? sourceIds : undefined, updatedAfter }, session.role, session.email);
    await createInvestigation(session.workspaceId, session.userId, question, grounded.evidence, grounded.answer, grounded.model, grounded.confidence, { declined: grounded.declined, retrieval: grounded.retrieval, warnings: grounded.warnings, sql: grounded.sql });
    return NextResponse.json(await getMeshState(session.workspaceId, session.role, session.email));
  }

  if (body.action === "unmask-record") {
    if (typeof body.recordId !== "string" || !body.recordId.trim()) return NextResponse.json({ error: "recordId is required." }, { status: 400 });
    try { return NextResponse.json(revealMaskedRecord(getDb(), { workspaceId: session.workspaceId, userId: session.userId, role: session.role, email: session.email, recordId: body.recordId.trim(), reason: typeof body.reason === "string" ? body.reason : "" })); }
    catch (error) {
      if (error instanceof RevealError) return NextResponse.json({ error: error.message }, { status: error.status });
      return NextResponse.json({ error: "Could not reveal this record." }, { status: 500 });
    }
  }

  return NextResponse.json({ error: "Unknown mesh action." }, { status: 400 });
}

async function getSession() {
  try { return { session: await requireSession(), demo: false }; }
  catch (error) {
    if (process.env.NODE_ENV !== "production" || process.env.VYNMESH_DEMO_AUTH === "true") return { session: { userId: "user-demo", workspaceId: "workspace-northstar", role: "owner" as const }, demo: true };
    throw error;
  }
}

function setDemoCookie(response: NextResponse) {
  response.cookies.set(SESSION_COOKIE, createSessionToken("user-demo", "workspace-northstar"), sessionCookieOptions());
}

function provisionCustomSource(kind: "json" | "document", slug: string) {
  const customRoot = path.join(sourcesRoot, "custom");
  mkdirSync(customRoot, { recursive: true });
  if (kind === "document") {
    const dir = path.join(customRoot, slug);
    mkdirSync(dir, { recursive: true });
    const starter = path.join(dir, "notes.txt");
    if (!existsSync(starter)) writeFileSync(starter, `Starter document for ${slug}. Replace this file with real content, then ingest the source.`);
    return path.join("custom", slug);
  }
  const filePath = path.join(customRoot, `${slug}.json`);
  if (!existsSync(filePath)) writeFileSync(filePath, JSON.stringify([{ title: `${slug} starter event`, note: `Starter record for ${slug}. Replace this file with real events, then ingest the source.` }], null, 2));
  return path.join("custom", `${slug}.json`);
}

function parseConfig(value: string) {
  try { const parsed = JSON.parse(value) as unknown; if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(); return parsed as Record<string, string>; }
  catch { throw new Error("Connection details must be valid JSON."); }
}

let bootstrapped = false;
async function bootstrapDemoData(workspaceId: string, userId: string) {
  if (bootstrapped) return;
  bootstrapped = true;
  ensureSampleSources();
  const db = getDb();
  const existing = db.prepare("select count(*) as count from sources where workspace_id = ? and deleted_at is null").get(workspaceId) as { count: number };
  if (existing.count > 0) return;
  await addSource(workspaceId, userId, { name: "orders-prod", kind: "sqlite", locator: "orders.db" });
  await addSource(workspaceId, userId, { name: "finance-risk-events", kind: "json", locator: "risk-events.json" });
  await addSource(workspaceId, userId, { name: "customer-docs", kind: "document", locator: "documents" });
  const sourceIds = (db.prepare("select id from sources where workspace_id = ? and deleted_at is null").all(workspaceId) as Array<{ id: string }>).map((row) => row.id);
  for (const sourceId of sourceIds) await ingestSource(workspaceId, userId, sourceId);
}
