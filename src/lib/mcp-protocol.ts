/** Minimal stateless MCP (Streamable HTTP, JSON responses) server: initialize, ping, tools/list, tools/call. */
export const MCP_PROTOCOL_VERSION = "2025-06-18";
const SUPPORTED_VERSIONS = new Set(["2025-06-18", "2025-03-26", "2024-11-05"]);

export type McpTool = { name: string; title: string; description: string; inputSchema: Record<string, unknown>; run: (args: Record<string, unknown>) => Promise<unknown> };
type JsonRpcMessage = { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown };
export type McpReply = { status: number; body?: unknown };

const rpcError = (id: unknown, code: number, message: string): McpReply => ({ status: 200, body: { jsonrpc: "2.0", id: id ?? null, error: { code, message } } });
const rpcResult = (id: unknown, result: unknown): McpReply => ({ status: 200, body: { jsonrpc: "2.0", id, result } });

export async function handleMcpMessage(message: unknown, tools: McpTool[], serverInfo = { name: "vynmesh", version: "1.0.0" }): Promise<McpReply> {
  if (Array.isArray(message)) return rpcError(null, -32600, "Batch requests are not supported.");
  if (!message || typeof message !== "object") return rpcError(null, -32700, "Parse error.");
  const { jsonrpc, id, method, params } = message as JsonRpcMessage;
  if (jsonrpc !== "2.0") return rpcError(id, -32600, "Invalid request: jsonrpc must be \"2.0\".");
  // Notifications and client responses get no JSON-RPC reply.
  if (id === undefined || typeof method !== "string") return { status: 202 };
  const args = (params && typeof params === "object" ? params : {}) as Record<string, unknown>;

  if (method === "initialize") {
    const requested = typeof args.protocolVersion === "string" ? args.protocolVersion : MCP_PROTOCOL_VERSION;
    return rpcResult(id, { protocolVersion: SUPPORTED_VERSIONS.has(requested) ? requested : MCP_PROTOCOL_VERSION, capabilities: { tools: { listChanged: false } }, serverInfo, instructions: "Governed access to your organisation's VynMesh data. Every call is limited to the sources and records the token owner may read; masked values stay masked." });
  }
  if (method === "ping") return rpcResult(id, {});
  if (method === "tools/list") return rpcResult(id, { tools: tools.map(({ name, title, description, inputSchema }) => ({ name, title, description, inputSchema })) });
  if (method === "tools/call") {
    const tool = tools.find((candidate) => candidate.name === args.name);
    if (!tool) return rpcError(id, -32602, `Unknown tool: ${String(args.name)}`);
    try {
      const output = await tool.run((args.arguments && typeof args.arguments === "object" ? args.arguments : {}) as Record<string, unknown>);
      return rpcResult(id, { content: [{ type: "text", text: JSON.stringify(output, null, 2) }], structuredContent: output, isError: false });
    } catch (error) {
      return rpcResult(id, { content: [{ type: "text", text: error instanceof Error ? error.message : "Tool failed." }], isError: true });
    }
  }
  return rpcError(id, -32601, `Method not found: ${method}`);
}
