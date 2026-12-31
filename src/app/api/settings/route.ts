import { NextResponse } from "next/server";
import { canManageSources, requireSession } from "@/lib/auth";
import { resolveAiEndpoint } from "@/lib/ai-providers";
import { getDb } from "@/lib/db";
import { getEmbeddingRuntime, getWorkspaceSettings, saveWorkspaceSettings } from "@/lib/settings-store";
import { enqueueJob } from "@/lib/sync-jobs";
import { kickWorker } from "@/lib/worker";

export const runtime = "nodejs";

export async function GET() {
  try {
    const session = await requireSession();
    if (!canManageSources(session.role)) return NextResponse.json({ error: "Settings require an administrator role." }, { status: 403 });
    return NextResponse.json(await getWorkspaceSettings(session.workspaceId));
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "Could not load settings." }, { status: 401 });
  }
}

export async function PUT(request: Request) {
  try {
    const session = await requireSession();
    if (!canManageSources(session.role)) return NextResponse.json({ error: "Settings require an administrator role." }, { status: 403 });
    const body = await request.json() as { aiProvider?: string; aiEndpoint?: string; aiModel?: string; aiApiKey?: string; aiEmbeddingModel?: string; retentionDays?: number };
    if (!body.aiProvider?.trim() || !body.aiModel?.trim()) return NextResponse.json({ error: "Provider and model are required." }, { status: 400 });
    const endpoint = resolveAiEndpoint(body.aiProvider.trim(), body.aiEndpoint);
    if (body.retentionDays !== undefined && (!Number.isInteger(body.retentionDays) || body.retentionDays < 1 || body.retentionDays > 3650)) return NextResponse.json({ error: "Retention must be between 1 and 3650 days." }, { status: 400 });
    await saveWorkspaceSettings(session.workspaceId, session.userId, { aiProvider: body.aiProvider.trim(), aiEndpoint: endpoint, aiModel: body.aiModel.trim(), aiApiKey: body.aiApiKey?.trim() || undefined, aiEmbeddingModel: body.aiEmbeddingModel?.trim().slice(0, 200) ?? "", retentionDays: body.retentionDays ?? 365 });
    if (await getEmbeddingRuntime(session.workspaceId)) { await enqueueJob(await getDb(), { workspaceId: session.workspaceId, kind: "embed", requestedBy: session.userId }); kickWorker(); }
    return NextResponse.json(await getWorkspaceSettings(session.workspaceId));
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "Could not save settings." }, { status: 400 });
  }
}
