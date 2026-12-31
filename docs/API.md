# VynMesh API and MCP server

VynMesh exposes the same governed data used by the web app through a REST API (`/api/v1`) and a Model Context Protocol (MCP) server (`/api/mcp`). Every call runs as a real workspace member: source access levels, item permissions, masking, AI-use policies, and the audit log all apply exactly as they do in the browser.

## API tokens

Create a token in **Settings → API tokens**. It is shown once, in the form `vm_…`. VynMesh stores only its SHA-256 hash.

- A token acts as the user who created it, **with that user's current role**. If you change the role, the token's access changes too. If you block the member, the token stops working.
- Tokens expire after the number of days chosen at creation (default 90; 0 means never). Revoke them at any time from the same tab. Admins see and can revoke every token in the workspace.
- Send the token as `Authorization: Bearer vm_…`.
- Tokens grant only `/api/v1` and `/api/mcp`. They are refused on admin and settings routes.

Rate limits are per user per minute: 120 for REST reads, 30 for `ask`, and 60 for MCP. When you go over, the response is `429` with `Retry-After: 60`.

## REST API v1

All responses are JSON. When you are signed in, the browser session cookie also works for `/api/v1`.

| Method and path | Purpose |
|---|---|
| `GET /api/v1/sources` | Sources you may read: id, name, kind, status, description, owner, last sync, record count |
| `GET /api/v1/catalog` | Fields, descriptions, masked and likely-sensitive fields, per source |
| `GET /api/v1/collections` | Named source sets (only sources you may read are listed) |
| `GET /api/v1/search?q=…` or `POST /api/v1/search` `{"query": "…"}` | Governed hybrid search. Returns excerpts with record and source ids and no AI answer |
| `POST /api/v1/ask` `{"question": "…"}` | Grounded answer with citations, confidence breakdown, warnings, and any SQL used. Saved to the answer history. Needs the analyst role or higher |
| `GET /api/v1/answers/{id}` | A saved answer you are allowed to see |

### Scope filters

Search and ask accept the same filters. For a GET, pass them as query parameters; list values may repeat or be comma-separated. For a POST, put them in the JSON body.

| Filter | GET parameter | JSON field |
|---|---|---|
| Source ids | `sourceId` | `sourceIds` (array) |
| Data type: `structured`, `semi-structured`, `unstructured` | `type` | `domains` (array) |
| Owner (case-insensitive exact match) | `owner` | `owner` |
| Collection | `collectionId` | `collectionId` |
| Updated in the last N days | `sinceDays` | `sinceDays` |
| Maximum results for search (default 20) | `limit` | `limit` |

Filters are combined with AND. If they match no source you may read, the result is empty.

```bash
curl -s -H "Authorization: Bearer $VYNMESH_TOKEN" "https://vynmesh.example.com/api/v1/search?q=refund&type=unstructured"

curl -s -X POST -H "Authorization: Bearer $VYNMESH_TOKEN" -H "Content-Type: application/json" \
  -d '{"question": "How many orders are delayed?", "sourceIds": ["source-…"]}' \
  https://vynmesh.example.com/api/v1/ask
```

## MCP server

`POST /api/mcp` implements the MCP Streamable HTTP transport (protocol `2025-06-18`; older versions are accepted). Details:

- Requests are JSON-RPC 2.0.
- Responses are plain JSON; there is no SSE stream.
- Notifications return `202`.
- `GET` and `DELETE` return `405`.

Access rules:

- A Bearer API token is required; session cookies are not accepted here.
- Requests with an `Origin` header for a different host are rejected with `403`.

| Tool | What it does |
|---|---|
| `search` | Governed search (`query`, optional `limit` and scope filters) |
| `list_sources` | Readable sources and collections |
| `get_catalog` | Fields, descriptions, and masking per source |
| `ask` | Grounded, cited answer that is saved and audited. Listed only for analysts and above |

Example client configuration (for clients that support remote HTTP servers with headers):

```json
{
  "mcpServers": {
    "vynmesh": {
      "type": "http",
      "url": "https://vynmesh.example.com/api/mcp",
      "headers": { "Authorization": "Bearer vm_…" }
    }
  }
}
```

## SIEM export

Admins set this up in **Policies → SIEM export**. Audit events are delivered in order, in batches of up to 200, about every 10 seconds:

- **Webhook:** `POST` with a body of `{"source": "vynmesh", "workspaceId": "…", "events": [...]}`. When a signing secret is set, each request carries:
  - `X-VynMesh-Timestamp`: Unix seconds.
  - `X-VynMesh-Signature`: `sha256=` followed by the hex HMAC-SHA256 of `${timestamp}.${rawBody}`, keyed with the secret.
- **Syslog:** `udp://host:port` or `tcp://host:port`. Messages are RFC 5424, with octet-counting framing over TCP.

A delivery cursor advances only after a successful send. Failed batches are retried on the next run, and the last error is shown on the Policies screen. When you first enable export, only new events are sent unless you choose to replay the history.

Verify a webhook signature (Node.js):

```js
import { createHmac, timingSafeEqual } from "node:crypto";

function verify(rawBody, headers, secret) {
  const ts = headers["x-vynmesh-timestamp"];
  if (Math.abs(Date.now() / 1000 - Number(ts)) > 300) return false;
  const expected = Buffer.from(`sha256=${createHmac("sha256", secret).update(`${ts}.${rawBody}`).digest("hex")}`);
  const given = Buffer.from(headers["x-vynmesh-signature"] ?? "");
  return given.length === expected.length && timingSafeEqual(given, expected);
}
```
