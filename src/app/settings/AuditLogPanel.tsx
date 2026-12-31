"use client";

import { useEffect, useState } from "react";
import { Loader2, RefreshCw } from "lucide-react";
import type { AuditEntry } from "@/lib/audit-store";

async function fetchAudit(): Promise<AuditEntry[]> {
  const response = await fetch("/api/settings/audit?limit=200", { cache: "no-store" });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error ?? "Could not load the audit log.");
  return data;
}
const message = (reason: unknown) => reason instanceof Error ? reason.message : "Could not load the audit log.";

export default function AuditLogPanel() {
  const [entries, setEntries] = useState<AuditEntry[] | null>(null);
  const [exportFrom, setExportFrom] = useState("");
  const [exportTo, setExportTo] = useState("");
  const [filter, setFilter] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => { void fetchAudit().then(setEntries, (reason: unknown) => setError(message(reason))); }, []);
  async function load() {
    setLoading(true); setError("");
    try { setEntries(await fetchAudit()); } catch (reason) { setError(message(reason)); } finally { setLoading(false); }
  }

  const query = filter.trim().toLowerCase();
  const shown = (entries ?? []).filter((entry) => !query || [entry.action, entry.actor, entry.detail, entry.resourceType, entry.resourceId ?? "", entry.ip].some((value) => value.toLowerCase().includes(query)));

  function exportHref(format: "csv" | "json") { const params = new URLSearchParams({ format }); if (exportFrom) params.set("from", exportFrom); if (exportTo) params.set("to", exportTo); return `/api/settings/audit?${params}`; }

  return <div className="settings-card">
    <div className="settings-card-heading"><div><h4>Audit log</h4><p>Who did what, and when, in this workspace (latest 200 entries).</p></div>
      <button type="button" className="btn-secondary" onClick={() => void load()} disabled={loading}>{loading ? <Loader2 size={14} className="spin" /> : <RefreshCw size={14} />} Refresh</button></div>
    {error && <div className="settings-error">{error}</div>}
    <div className="audit-export"><label>From<input type="date" value={exportFrom} onChange={(event) => setExportFrom(event.target.value)} /></label><label>To<input type="date" value={exportTo} onChange={(event) => setExportTo(event.target.value)} /></label><a className="btn-secondary" href={exportHref("csv")}>Export CSV</a><a className="btn-secondary" href={exportHref("json")}>Export JSON</a></div>
    <label>Filter<input value={filter} onChange={(event) => setFilter(event.target.value)} placeholder="Action, user, resource or IP" /></label>
    <p className="audit-count">{entries === null ? (error ? "Audit log unavailable." : "Loading…") : `${shown.length} of ${entries.length} entries`}</p>
    {entries !== null && (shown.length === 0
      ? <p className="audit-empty">{entries.length === 0 ? "No audit entries yet — actions will appear here." : "No entries match this filter."}</p>
      : <div className="audit-table-wrap" tabIndex={0} aria-label="Audit log entries">
        <table className="audit-table">
          <thead><tr><th scope="col">When</th><th scope="col">Who</th><th scope="col">Action</th><th scope="col">Resource &amp; detail</th><th scope="col">IP address</th></tr></thead>
          <tbody>{shown.map((entry) => <tr key={entry.id}>
            <td data-label="When" title={entry.ts}><span>{new Date(entry.ts).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit" })}</span></td>
            <td data-label="Who" className="audit-muted"><span>{entry.actor}</span></td>
            <td data-label="Action" className="audit-action"><span>{entry.action}</span></td>
            <td data-label="Resource & detail"><div className="audit-resource">{entry.resourceType}
              {entry.resourceId && <span className="audit-muted">{entry.resourceId}</span>}
              {entry.detail && <span className="audit-detail">{entry.detail}</span>}
            </div></td>
            <td data-label="IP address" className="audit-muted"><span>{entry.ip}</span></td>
          </tr>)}</tbody>
        </table>
      </div>)}
  </div>;
}
