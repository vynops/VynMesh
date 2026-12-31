import { NextResponse } from "next/server";
import { authenticateApi, type ApiCaller } from "@/lib/api-auth";
import { listSourcesForApi } from "@/lib/api-v1";
import { askAndRecord } from "@/lib/ask";
import { canWrite } from "@/lib/auth";
import { buildCatalog } from "@/lib/catalog";
import { listCollections } from "@/lib/collections";
import { getDb } from "@/lib/db";
import { handleMcpMessage, type McpTool } from "@/lib/mcp-protocol";
import { searchRecords } from "@/lib/search";

export const runtime = "nodejs";

const scopeSchema = { sourceIds: { type: "array", items: { type: "string" }, description: "Limit to these source ids (see list_sources)." }, domains: { type: "array", items: { type: "string", enum: ["structured", "semi-structured", "unstructured"] } }, owner: { type: "string", description: "Only sources with this owner." }, collectionId: { type: "string" }, sinceDays: { type: "number", description: "Only records updated in the last N days." } };

function toolsFor(caller: ApiCaller): McpTool[] {
  const tools: McpTool[] = [
    { name: "search", title: "Search governed data", description: "Keyword + semantic search over the records this user may read. Returns excerpts with source and record ids; no AI answer.", inputSchema: { type: "object", properties: { query: { type: "string" }, limit: { type: "number", minimum: 1, maximum: 50 }, ...scopeSchema }, required: ["query"] }, run: (args) => searchRecords(caller, args.query, args, args.limit ?? 10) },
    { name: "list_sources", title: "List data sources", description: "Connected sources this user may read, with owner, type and record counts.", inputSchema: { type: "object", properties: {} }, run: async () => ({ sources: await listSourcesForApi(caller), collections: await listCollections(await getDb(), caller.workspaceId, caller.role) }) },
    { name: "get_catalog", title: "Get data catalog", description: "Fields, descriptions and masking for each readable source.", inputSchema: { type: "object", properties: {} }, run: async () => ({ sources: await buildCatalog(await getDb(), caller.workspaceId, caller.role, caller.email) }) },
  ];
  if (canWrite(caller.role)) tools.push({ name: "ask", title: "Ask a grounded question", description: "Answer a question only from cited evidence in governed sources. Declines when evidence is weak. Saved to the user's answer history and audit log.", inputSchema: { type: "object", properties: { question: { type: "string" }, ...scopeSchema }, required: ["question"] }, run: async (args) => { const answer = await askAndRecord(caller, args.question, args); return { id: answer.investigationId, answer: answer.answer, declined: answer.declined, confidence: answer.confidenceDetail, warnings: answer.warnings, evidence: answer.evidence }; } });
  return tools;
}

/** Browsers may only call this from the same origin (DNS-rebinding protection required by the MCP spec). */
function originAllowed(request: Request) {
  const origin = request.headers.get("origin");
  if (!origin) return true;
  try { return new URL(origin).host === (request.headers.get("x-forwarded-host") ?? request.headers.get("host")); } catch { return false; }
}

export async function POST(request: Request) {
  if (!originAllowed(request)) return NextResponse.json({ error: "Origin not allowed." }, { status: 403 });
  const { caller, error } = await authenticateApi(request, { allowSession: false, limit: 60 });
  if (error) return error;
  let message: unknown;
  try { message = await request.json(); } catch { return NextResponse.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error." } }, { status: 400 }); }
  const reply = await handleMcpMessage(message, toolsFor(caller), { name: "vynmesh", version: process.env.npm_package_version ?? "1.0.0" });
  return reply.body === undefined ? new NextResponse(null, { status: reply.status }) : NextResponse.json(reply.body, { status: reply.status });
}

export async function GET() {
  return NextResponse.json({ error: "This MCP endpoint is stateless; send JSON-RPC requests with POST." }, { status: 405, headers: { Allow: "POST" } });
}

export async function DELETE() {
  return new NextResponse(null, { status: 405, headers: { Allow: "POST" } });
}
