import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { explainConfidence } from "../src/lib/answering.ts";
import { createApiToken, listApiTokens, revokeApiToken, verifyApiToken } from "../src/lib/api-tokens.ts";
import { NO_SOURCES, listCollections, resolveScope, saveCollection } from "../src/lib/collections.ts";
import { BUILT_IN_KINDS, getConnector, readWithConnector } from "../src/lib/connector-sdk.ts";
import { handleMcpMessage, type McpTool } from "../src/lib/mcp-protocol.ts";
import { sqliteRateLimitStore } from "../src/lib/rate-limit.ts";
import { applyRetention } from "../src/lib/retention.ts";
import { migratePlatformSchema, SCHEMA_SQL } from "../src/lib/schema.ts";
import { encryptWebhookSecret, forwardAuditEvents, toSyslogLine, validateSyslogTarget, validateWebhookUrl } from "../src/lib/siem.ts";
import { linkTraces, recordTrace, tracesForInvestigation } from "../src/lib/tracing.ts";
import { addSource, createIndexDb, doc, ingest } from "./helpers/index-db.ts";

process.env.CONNECTOR_CONFIG_KEY ??= "test-key-for-round4";

function addUser(db: Database.Database, id: string, role = "analyst") {
  db.prepare("insert into users (id, email, display_name) values (?, ?, ?)").run(id, `${id}@example.com`, id);
  db.prepare("insert into workspace_memberships (workspace_id, user_id, role) values ('ws', ?, ?)").run(id, role);
}

function audit(db: Database.Database, action: string) {
  db.prepare("insert into audit_events (workspace_id, user_id, action, resource_type) values ('ws', null, ?, 'test')").run(action);
}

test("A-19: rate limits are shared by every process using the same database", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "vm-rl-"));
  const file = path.join(dir, "rl.db");
  const first = new Database(file);
  first.exec(SCHEMA_SQL); migratePlatformSchema(first);
  const second = new Database(file);
  try {
    const a = sqliteRateLimitStore(first);
    const b = sqliteRateLimitStore(second);
    assert.equal(a.hit("login:1.2.3.4", 60_000, 1_000), 1);
    assert.equal(b.hit("login:1.2.3.4", 60_000, 2_000), 2);
    assert.equal(a.hit("login:1.2.3.4", 60_000, 3_000), 3);
    assert.equal(b.hit("login:1.2.3.4", 60_000, 70_000), 1, "window resets after it expires");
  } finally { first.close(); second.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("C-9: confidence explains itself and drops for conflicts and stale evidence", () => {
  const base = { strength: 0.9, citedCount: 3, evidenceCount: 3, declined: false, modelUsed: true };
  const fresh = explainConfidence({ ...base, conflicts: 0, evidenceAgesDays: [2, 5, 10] });
  const conflicted = explainConfidence({ ...base, conflicts: 2, evidenceAgesDays: [2, 5, 10] });
  const stale = explainConfidence({ ...base, conflicts: 0, evidenceAgesDays: [800, 900, 1000] });
  assert.deepEqual(fresh.factors.map((factor) => factor.name), ["coverage", "citations", "agreement", "freshness"]);
  assert.ok(conflicted.score < fresh.score && stale.score < fresh.score);
  assert.equal(explainConfidence({ ...base, declined: true, citedCount: 0 }).level, "low");
});

test("D-8: AI calls are traced with prompt version and linked to the saved answer", () => {
  const db = createIndexDb();
  const id = recordTrace(db, { workspaceId: "ws", purpose: "answer", provider: "openai-compatible", model: "m", evidenceIds: ["r1"], masking: { maskedColumns: { s: ["email"] } }, status: "ok", latencyMs: 12 });
  linkTraces(db, "ws", [id], "investigation-1");
  const [trace] = tracesForInvestigation(db, "ws", "investigation-1");
  assert.equal(trace.promptVersion, "grounded-answer-v3");
  assert.deepEqual(trace.evidenceIds, ["r1"]);
  assert.deepEqual(trace.masking, { maskedColumns: { s: ["email"] } });
});

test("D-9: retention deletes old answers and purged records, except under legal hold or when cited", () => {
  const db = createIndexDb();
  addSource(db, "s1");
  ingest(db, "s1", [doc("a", "alpha"), doc("b", "bravo"), doc("c", "charlie")]);
  const [cited, purged] = ["a", "b"].map((locator) => (db.prepare("select id from catalog_records where source_id = 's1' and title = ?").get(locator) as { id: string }).id);
  db.prepare("update catalog_records set removed_at = '2020-01-01 00:00:00' where id in (?, ?)").run(cited, purged);
  db.prepare("update sources set retention_days = 30 where id = 's1'").run();
  db.prepare("insert into workspace_settings (workspace_id, answer_retention_days) values ('ws', 90)").run();
  db.prepare("insert into investigations (id, workspace_id, user_id, question, created_at) values ('old', 'ws', 'u', 'q', '2020-01-01 00:00:00'), ('new', 'ws', 'u', 'q', datetime('now'))").run();
  db.prepare("insert into investigation_evidence (investigation_id, record_id, relevance, excerpt, citation) values ('new', ?, 1, 'x', '[1]')").run(cited);
  db.prepare("insert into investigation_evidence (investigation_id, record_id, relevance, excerpt, citation) values ('old', ?, 1, 'x', '[1]')").run(purged);

  db.prepare("update workspace_settings set legal_hold = 1").run();
  assert.equal(applyRetention(db)[0].skippedForLegalHold, true);
  assert.equal((db.prepare("select count(*) as n from investigations").get() as { n: number }).n, 2);

  db.prepare("update workspace_settings set legal_hold = 0").run();
  const [result] = applyRetention(db);
  assert.equal(result.answersDeleted, 1);
  assert.equal(result.recordsPurged, 1, "the record only cited by the deleted answer is purged; the one cited by a kept answer stays");
  assert.ok(db.prepare("select 1 from catalog_records where id = ?").get(cited));
  assert.equal(db.prepare("select 1 from catalog_records where id = ?").get(purged), undefined);
  assert.equal((db.prepare("select count(*) as n from record_chunks where record_id = ?").get(purged) as { n: number }).n, 0);
  assert.ok(db.prepare("select 1 from audit_events where action = 'Retention applied'").get());

  db.prepare("update sources set legal_hold = 1").run();
  db.prepare("update catalog_records set removed_at = '2020-01-01 00:00:00' where title = 'c'").run();
  assert.equal(applyRetention(db)[0].recordsPurged, 0, "source legal hold blocks purging");
});

test("D-11: audit events go to the webhook with an HMAC signature; the cursor only moves on success", async () => {
  const db = createIndexDb();
  db.prepare("insert into workspace_settings (workspace_id, siem_webhook_url, siem_webhook_secret) values ('ws', 'https://siem.example/ingest', ?)").run(encryptWebhookSecret("s3cret"));
  audit(db, "one"); audit(db, "two");
  let fail = true;
  const received: Array<{ body: string; headers: Record<string, string> }> = [];
  const fakeFetch = (async (_url: string, init: RequestInit) => {
    if (fail) return new Response("down", { status: 503 });
    received.push({ body: String(init.body), headers: init.headers as Record<string, string> });
    return new Response("ok");
  }) as typeof fetch;

  assert.equal(await forwardAuditEvents(db, { fetch: fakeFetch }), 0);
  const failed = db.prepare("select siem_cursor, siem_last_error from workspace_settings").get() as { siem_cursor: number; siem_last_error: string };
  assert.equal(failed.siem_cursor, 0);
  assert.match(failed.siem_last_error, /503/);

  fail = false;
  assert.equal(await forwardAuditEvents(db, { fetch: fakeFetch }), 2);
  const [{ body, headers }] = received;
  assert.deepEqual(JSON.parse(body).events.map((event: { action: string }) => event.action), ["one", "two"]);
  const expected = `sha256=${createHmac("sha256", "s3cret").update(`${headers["X-VynMesh-Timestamp"]}.${body}`).digest("hex")}`;
  assert.equal(headers["X-VynMesh-Signature"], expected);
  assert.equal(await forwardAuditEvents(db, { fetch: fakeFetch }), 0, "nothing is re-sent");
});

test("D-11: syslog lines follow RFC 5424 and targets are validated", async () => {
  const line = toSyslogLine({ id: 1, workspaceId: "ws", userId: null, action: "x", resourceType: "t", resourceId: null, details: {}, createdAt: "2026-01-02 03:04:05" }, "host");
  assert.match(line, /^<110>1 2026-01-02T03:04:05\.000Z host vynmesh - audit - \{/);
  assert.equal(validateSyslogTarget("udp://10.0.0.5:514"), "udp://10.0.0.5:514");
  assert.throws(() => validateSyslogTarget("http://x:514"));
  assert.throws(() => validateWebhookUrl("file:///etc/passwd"));
  const db = createIndexDb();
  db.prepare("insert into workspace_settings (workspace_id, siem_syslog) values ('ws', 'udp://127.0.0.1:5514')").run();
  audit(db, "one");
  const sent: string[][] = [];
  assert.equal(await forwardAuditEvents(db, { sendSyslog: async (_target, lines) => { sent.push(lines); } }), 1);
  assert.equal(sent[0].length, 1);
});

test("F-3/B-8: collections and owner filters narrow the scope; a filter that matches nothing matches nothing", () => {
  const db = createIndexDb();
  addUser(db, "admin", "admin");
  addSource(db, "fin"); addSource(db, "hr"); addSource(db, "ops");
  db.prepare("update sources set owner = 'Finance Team' where id = 'fin'").run();
  db.prepare("update sources set access_role = 'admin' where id = 'hr'").run();
  const id = saveCollection(db, "ws", "admin", { name: "Back office", sourceIds: ["fin", "hr", "missing"] });
  assert.deepEqual(resolveScope(db, "ws", { collectionId: id }).sourceIds?.sort(), ["fin", "hr"]);
  assert.deepEqual(resolveScope(db, "ws", { owner: "finance team" }).sourceIds, ["fin"]);
  assert.deepEqual(resolveScope(db, "ws", { owner: "Finance Team", sourceIds: ["ops"] }).sourceIds, NO_SOURCES);
  assert.deepEqual(resolveScope(db, "ws", { domains: ["unstructured", "bogus"], sinceDays: 7 }).domains, ["unstructured"]);
  assert.equal(resolveScope(db, "ws", {}).sourceIds, undefined);
  assert.deepEqual(listCollections(db, "ws", "viewer")[0].sourceIds, ["fin"], "viewers only see sources they may read");
  assert.throws(() => saveCollection(db, "ws", "admin", { name: "Back office", sourceIds: [] }), /UNIQUE/);
});

test("F-7: API tokens are stored hashed, follow the user's current role, and stop working when revoked, expired or blocked", () => {
  const db = createIndexDb();
  addUser(db, "ana", "analyst"); addUser(db, "vic", "viewer");
  const { id, token } = createApiToken(db, "ws", "ana", "script");
  assert.match(token, /^vm_/);
  assert.equal(db.prepare("select 1 from api_tokens where token_hash = ?").get(token), undefined, "plaintext is never stored");
  assert.equal(verifyApiToken(db, token)?.role, "analyst");
  db.prepare("update workspace_memberships set role = 'viewer' where user_id = 'ana'").run();
  assert.equal(verifyApiToken(db, token)?.role, "viewer");
  assert.equal(listApiTokens(db, "ws", "vic", "viewer").length, 0, "non-admins only list their own tokens");
  assert.throws(() => revokeApiToken(db, "ws", "vic", "viewer", id), /not found/);
  db.prepare("update workspace_memberships set is_blocked = 1 where user_id = 'ana'").run();
  assert.equal(verifyApiToken(db, token), null);
  db.prepare("update workspace_memberships set is_blocked = 0 where user_id = 'ana'").run();
  revokeApiToken(db, "ws", "ana", "viewer", id);
  assert.equal(verifyApiToken(db, token), null);
  const expired = createApiToken(db, "ws", "ana", "old", 1);
  db.prepare("update api_tokens set expires_at = '2020-01-01 00:00:00' where id = ?").run(expired.id);
  assert.equal(verifyApiToken(db, expired.token), null);
  assert.equal(verifyApiToken(db, "not-a-token"), null);
});

test("F-8: MCP server speaks JSON-RPC: initialize, tools/list, tools/call, notifications and errors", async () => {
  const tools: McpTool[] = [{ name: "search", title: "Search", description: "d", inputSchema: { type: "object" }, run: async (args) => ({ echo: args.query }) }, { name: "boom", title: "Boom", description: "d", inputSchema: { type: "object" }, run: async () => { throw new Error("nope"); } }];
  const init = await handleMcpMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } }, tools);
  assert.equal((init.body as { result: { protocolVersion: string } }).result.protocolVersion, "2025-06-18");
  assert.equal((await handleMcpMessage({ jsonrpc: "2.0", method: "notifications/initialized" }, tools)).status, 202);
  const list = await handleMcpMessage({ jsonrpc: "2.0", id: 2, method: "tools/list" }, tools);
  assert.deepEqual((list.body as { result: { tools: Array<{ name: string; run?: unknown }> } }).result.tools.map((tool) => [tool.name, "run" in tool]), [["search", false], ["boom", false]]);
  const call = await handleMcpMessage({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "search", arguments: { query: "q" } } }, tools);
  assert.deepEqual((call.body as { result: { structuredContent: unknown; isError: boolean } }).result, { content: [{ type: "text", text: JSON.stringify({ echo: "q" }, null, 2) }], structuredContent: { echo: "q" }, isError: false });
  const failed = await handleMcpMessage({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "boom" } }, tools);
  assert.equal((failed.body as { result: { isError: boolean } }).result.isError, true);
  assert.equal(((await handleMcpMessage({ jsonrpc: "2.0", id: 5, method: "nope" }, tools)).body as { error: { code: number } }).error.code, -32601);
  assert.equal(((await handleMcpMessage([{}], tools)).body as { error: { code: number } }).error.code, -32600);
});

test("A-18: every connector kind is registered and required settings are checked before reading", async () => {
  for (const kind of BUILT_IN_KINDS) assert.ok(getConnector(kind), kind);
  await assert.rejects(readWithConnector("postgres", { locator: "", config: { connectionString: "postgres://x" } }), /missing required settings: query/);
  await assert.rejects(readWithConnector("nope", { locator: "", config: {} }), /Unsupported source kind/);
});
