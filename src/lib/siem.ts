import { createHmac } from "node:crypto";
import dgram from "node:dgram";
import net from "node:net";
import { hostname } from "node:os";
import type Database from "better-sqlite3";
import { decryptConfig, encryptConfig } from "./secrets.ts";

export type AuditEvent = { id: number; workspaceId: string; userId: string | null; action: string; resourceType: string; resourceId: string | null; details: unknown; createdAt: string };
export type SiemStatus = { webhookUrl: string; hasSecret: boolean; syslog: string; cursor: number; pending: number; lastError: string | null; lastSentAt: string | null };
type Deps = { fetch?: typeof fetch; sendSyslog?: (target: string, lines: string[]) => Promise<void>; batchSize?: number; maxBatches?: number };

export function validateWebhookUrl(value: string) {
  if (!value) return "";
  const url = new URL(value);
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("Webhook URL must use http or https.");
  return url.toString();
}

export function validateSyslogTarget(value: string) {
  if (!value) return "";
  const match = /^(udp|tcp):\/\/([^:/\s]+):(\d{1,5})$/.exec(value.trim());
  if (!match || Number(match[3]) < 1 || Number(match[3]) > 65535) throw new Error("Syslog target must look like udp://host:514 or tcp://host:6514.");
  return value.trim();
}

export function encryptWebhookSecret(secret: string) { return secret ? encryptConfig({ secret }) : null; }

export function signPayload(secret: string, timestamp: string, body: string) {
  return `sha256=${createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")}`;
}

/** RFC 5424, facility log-audit (13), severity informational (6). */
export function toSyslogLine(event: AuditEvent, host = hostname()) {
  return `<110>1 ${new Date(`${event.createdAt.replace(" ", "T")}Z`).toISOString()} ${host.replace(/\s/g, "-") || "-"} vynmesh - audit - ${JSON.stringify(event)}`;
}

export function siemStatus(db: Database.Database, workspaceId: string): SiemStatus {
  const row = db.prepare("select siem_webhook_url, siem_webhook_secret, siem_syslog, siem_cursor, siem_last_error, siem_last_sent_at from workspace_settings where workspace_id = ?").get(workspaceId) as { siem_webhook_url: string; siem_webhook_secret: string | null; siem_syslog: string; siem_cursor: number; siem_last_error: string | null; siem_last_sent_at: string | null } | undefined;
  const cursor = row?.siem_cursor ?? 0;
  const pending = (db.prepare("select count(*) as count from audit_events where workspace_id = ? and id > ?").get(workspaceId, cursor) as { count: number }).count;
  return { webhookUrl: row?.siem_webhook_url ?? "", hasSecret: Boolean(row?.siem_webhook_secret), syslog: row?.siem_syslog ?? "", cursor, pending: row?.siem_webhook_url || row?.siem_syslog ? pending : 0, lastError: row?.siem_last_error ?? null, lastSentAt: row?.siem_last_sent_at ?? null };
}

/** Sends new audit events to each configured destination; the cursor only advances after every destination accepted the batch. */
export async function forwardAuditEvents(db: Database.Database, deps: Deps = {}) {
  const doFetch = deps.fetch ?? fetch;
  const sendSyslog = deps.sendSyslog ?? sendSyslogLines;
  const batchSize = deps.batchSize ?? 200;
  const targets = db.prepare("select workspace_id, siem_webhook_url, siem_webhook_secret, siem_syslog, siem_cursor from workspace_settings where siem_webhook_url != '' or siem_syslog != ''").all() as Array<{ workspace_id: string; siem_webhook_url: string; siem_webhook_secret: string | null; siem_syslog: string; siem_cursor: number }>;
  let sent = 0;
  for (const target of targets) {
    let cursor = target.siem_cursor;
    for (let batch = 0; batch < (deps.maxBatches ?? 5); batch += 1) {
      const rows = db.prepare("select id, workspace_id, user_id, action, resource_type, resource_id, details, created_at from audit_events where workspace_id = ? and id > ? order by id limit ?").all(target.workspace_id, cursor, batchSize) as Array<{ id: number; workspace_id: string; user_id: string | null; action: string; resource_type: string; resource_id: string | null; details: string; created_at: string }>;
      if (rows.length === 0) break;
      const events: AuditEvent[] = rows.map((row) => ({ id: row.id, workspaceId: row.workspace_id, userId: row.user_id, action: row.action, resourceType: row.resource_type, resourceId: row.resource_id, details: safeJson(row.details), createdAt: row.created_at }));
      try {
        if (target.siem_webhook_url) {
          const body = JSON.stringify({ source: "vynmesh", workspaceId: target.workspace_id, events });
          const timestamp = String(Math.floor(Date.now() / 1000));
          const secret = target.siem_webhook_secret ? decryptConfig(target.siem_webhook_secret).secret ?? "" : "";
          const response = await doFetch(target.siem_webhook_url, { method: "POST", headers: { "Content-Type": "application/json", "X-VynMesh-Timestamp": timestamp, ...(secret ? { "X-VynMesh-Signature": signPayload(secret, timestamp, body) } : {}) }, body, signal: AbortSignal.timeout(10_000), redirect: "error" });
          if (!response.ok) throw new Error(`Webhook returned HTTP ${response.status}.`);
        }
        if (target.siem_syslog) await sendSyslog(target.siem_syslog, events.map((event) => toSyslogLine(event)));
      } catch (error) {
        db.prepare("update workspace_settings set siem_last_error = ? where workspace_id = ?").run((error instanceof Error ? error.message : String(error)).slice(0, 300), target.workspace_id);
        break;
      }
      cursor = rows[rows.length - 1].id;
      sent += rows.length;
      db.prepare("update workspace_settings set siem_cursor = ?, siem_last_error = null, siem_last_sent_at = datetime('now') where workspace_id = ?").run(cursor, target.workspace_id);
      if (rows.length < batchSize) break;
    }
  }
  return sent;
}

export async function sendSyslogLines(target: string, lines: string[]) {
  const [, protocol, host, port] = /^(udp|tcp):\/\/([^:/\s]+):(\d+)$/.exec(target) ?? [];
  if (!protocol) throw new Error("Invalid syslog target.");
  if (protocol === "udp") {
    const socket = dgram.createSocket(net.isIPv6(host) ? "udp6" : "udp4");
    try { for (const line of lines) await new Promise<void>((resolve, reject) => socket.send(Buffer.from(line), Number(port), host, (error) => error ? reject(error) : resolve())); }
    finally { socket.close(); }
    return;
  }
  // RFC 6587 octet-counting framing.
  await new Promise<void>((resolve, reject) => {
    const socket = net.createConnection({ host, port: Number(port) }, () => socket.end(lines.map((line) => `${Buffer.byteLength(line)} ${line}`).join(""), () => resolve()));
    socket.setTimeout(10_000, () => socket.destroy(new Error("Syslog connection timed out.")));
    socket.on("error", reject);
  });
}

function safeJson(value: string) { try { return JSON.parse(value); } catch { return value; } }
