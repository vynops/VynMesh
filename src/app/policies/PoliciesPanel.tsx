"use client";

import { useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
import type { SiemStatus } from "@/lib/siem";

type SourcePolicy = { id: string; name: string; kind: string; owner: string; accessRole: string; maskedColumns: string[]; unmaskRole: string; aiPolicy: string; retentionDays: number; legalHold: boolean };
type Trace = { id: number; purpose: string; provider: string; model: string; prompt_version: string; status: string; latency_ms: number | null; error: string | null; investigation_id: string | null; created_at: string; email: string | null };
type PolicyState = { sources: SourcePolicy[]; workspace: { answerRetentionDays: number; legalHold: boolean }; siem: SiemStatus; traces: Trace[]; retention?: { answersDeleted: number; recordsPurged: number; skippedForLegalHold: boolean } };
type Collection = { id: string; name: string; description: string; sourceIds: string[] };

const roles = [{ value: "viewer", label: "Everyone" }, { value: "analyst", label: "Analysts+" }, { value: "admin", label: "Admins+" }, { value: "owner", label: "Owners" }];

async function post(url: string, body: Record<string, unknown>) {
  const response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error ?? "Request failed.");
  return data;
}

export default function PoliciesPanel() {
  const [state, setState] = useState<PolicyState | null>(null);
  const [collections, setCollections] = useState<Collection[]>([]);
  const [drafts, setDrafts] = useState<Record<string, SourcePolicy>>({});
  const [workspace, setWorkspace] = useState<PolicyState["workspace"] | null>(null);
  const [siem, setSiem] = useState({ webhookUrl: "", webhookSecret: "", syslog: "" });
  const [collectionDraft, setCollectionDraft] = useState<Collection>({ id: "", name: "", description: "", sourceIds: [] });
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  function apply(next: PolicyState) { setState(next); setWorkspace(next.workspace); setSiem({ webhookUrl: next.siem.webhookUrl, webhookSecret: "", syslog: next.siem.syslog }); }
  useEffect(() => {
    let active = true;
    fetch("/api/policies", { cache: "no-store" }).then(async (response) => { const data = await response.json(); if (!active) return; if (response.ok) apply(data); else setError(data.error ?? "Could not load policies."); }).catch(() => active && setError("Could not load policies."));
    fetch("/api/collections", { cache: "no-store" }).then(async (response) => { if (response.ok && active) setCollections((await response.json()).collections); }).catch(() => undefined);
    return () => { active = false; };
  }, []);

  async function run(work: () => Promise<void>, done: string) {
    setBusy(true); setError(""); setMessage("");
    try { await work(); setMessage(done); } catch (reason) { setError(reason instanceof Error ? reason.message : "Request failed."); } finally { setBusy(false); }
  }
  const savePolicies = (body: Record<string, unknown>, done: string) => run(async () => apply(await post("/api/policies", body)), done);
  const saveCollection = (body: Record<string, unknown>, done: string) => run(async () => { setCollections((await post("/api/collections", body)).collections); setCollectionDraft({ id: "", name: "", description: "", sourceIds: [] }); }, done);

  if (error && !state) return <p className="source-error">{error}</p>;
  if (!state || !workspace) return <p className="muted">Loading policies…</p>;
  const edit = (source: SourcePolicy, patch: Partial<SourcePolicy>) => setDrafts({ ...drafts, [source.id]: { ...(drafts[source.id] ?? source), ...patch } });

  return <>
    <p className="intro">Who can read each source, what stays masked, whether AI models may see it, how long data is kept, and where the audit trail is sent. Every change is recorded in the audit log.</p>
    {error && <p className="source-error">{error}</p>}
    {message && <p className="muted">{message}</p>}

    <h3 className="policy-heading">Retention &amp; legal hold</h3>
    <div className="catalog-card"><div className="policy-row">
      <label>Delete saved answers older than (days, 0 = keep)<input type="number" min={0} max={36500} value={workspace.answerRetentionDays} onChange={(event) => setWorkspace({ ...workspace, answerRetentionDays: Number(event.target.value) })} /></label>
      <label className="policy-check"><input type="checkbox" checked={workspace.legalHold} onChange={(event) => setWorkspace({ ...workspace, legalHold: event.target.checked })} /> Workspace legal hold (nothing is deleted)</label>
      <button type="button" disabled={busy} onClick={() => void savePolicies({ action: "update-workspace", ...workspace }, "Retention policy saved.")}>Save</button>
      <button type="button" className="btn-secondary" disabled={busy} onClick={() => void run(async () => { const next = await post("/api/policies", { action: "run-retention" }) as PolicyState; apply(next); setMessage(next.retention?.skippedForLegalHold ? "Legal hold is on; nothing was deleted." : `Retention applied: ${next.retention?.answersDeleted ?? 0} answers and ${next.retention?.recordsPurged ?? 0} removed records deleted.`); }, "")}>Apply now</button>
    </div><p className="muted">Retention also runs automatically every hour. Raw lake snapshots are not pruned by this policy.</p></div>

    <h3 className="policy-heading">Source policies</h3>
    {state.sources.length === 0 ? <p className="muted">No sources yet.</p> : <div className="catalog-list">{state.sources.map((original) => { const source = drafts[original.id] ?? original; return <div className="catalog-card" key={source.id}>
      <div className="catalog-head"><strong>{source.name}</strong><span className="muted">{source.kind}</span></div>
      <div className="policy-row">
        <label>Owner<input value={source.owner} maxLength={120} onChange={(event) => edit(source, { owner: event.target.value })} placeholder="Team or person" /></label>
        <label>Who can read<select value={source.accessRole} onChange={(event) => edit(source, { accessRole: event.target.value })}>{roles.map((role) => <option key={role.value} value={role.value}>{role.label}</option>)}</select></label>
        <label>Masked columns<input value={source.maskedColumns.join(", ")} onChange={(event) => edit(source, { maskedColumns: event.target.value.split(",").map((column) => column.trim()) })} placeholder="e.g. email, salary" /></label>
        <label>Who can reveal masked<select value={source.unmaskRole} onChange={(event) => edit(source, { unmaskRole: event.target.value })}><option value="none">Nobody</option>{roles.map((role) => <option key={role.value} value={role.value}>{role.label}</option>)}</select></label>
        <label>AI models<select value={source.aiPolicy} onChange={(event) => edit(source, { aiPolicy: event.target.value })}><option value="allow">May read this data</option><option value="extractive-only">Never send to AI (quote only)</option></select></label>
        <label>Purge removed records after (days, 0 = keep)<input type="number" min={0} max={36500} value={source.retentionDays} onChange={(event) => edit(source, { retentionDays: Number(event.target.value) })} /></label>
        <label className="policy-check"><input type="checkbox" checked={source.legalHold} onChange={(event) => edit(source, { legalHold: event.target.checked })} /> Legal hold</label>
        {drafts[source.id] && <button type="button" disabled={busy} onClick={() => void savePolicies({ action: "update-source", sourceId: source.id, ...source, maskedColumns: source.maskedColumns.filter(Boolean) }, `${source.name} policy saved.`).then(() => setDrafts((current) => { const next = { ...current }; delete next[source.id]; return next; }))}>Save</button>}
      </div>
    </div>; })}</div>}

    <h3 className="policy-heading">Collections</h3>
    <p className="muted">Group sources (for example &ldquo;Finance&rdquo; or &ldquo;Customer support&rdquo;) so people can search or ask within them. Access rules still apply per source.</p>
    <div className="catalog-list">{collections.map((collection) => <div className="catalog-card" key={collection.id}>
      <div className="catalog-head"><strong>{collection.name}</strong><span className="muted">{collection.sourceIds.length} source{collection.sourceIds.length === 1 ? "" : "s"}</span></div>
      {collection.description && <p className="catalog-text">{collection.description}</p>}
      <div className="policy-row"><button type="button" className="btn-secondary" onClick={() => setCollectionDraft(collection)}>Edit</button><button type="button" className="btn-secondary" disabled={busy} onClick={() => { if (window.confirm(`Delete collection "${collection.name}"? Sources are not affected.`)) void saveCollection({ action: "delete", id: collection.id }, "Collection deleted."); }}>Delete</button></div>
    </div>)}
      <form className="catalog-card" onSubmit={(event) => { event.preventDefault(); void saveCollection({ ...collectionDraft }, collectionDraft.id ? "Collection updated." : "Collection created."); }}>
        <strong>{collectionDraft.id ? `Edit ${collectionDraft.name}` : "New collection"}</strong>
        <div className="policy-row"><label>Name<input value={collectionDraft.name} maxLength={80} required onChange={(event) => setCollectionDraft({ ...collectionDraft, name: event.target.value })} /></label><label>Description<input value={collectionDraft.description} maxLength={500} onChange={(event) => setCollectionDraft({ ...collectionDraft, description: event.target.value })} /></label></div>
        <div className="catalog-fields">{state.sources.map((source) => <label key={source.id} className="policy-check"><input type="checkbox" checked={collectionDraft.sourceIds.includes(source.id)} onChange={(event) => setCollectionDraft({ ...collectionDraft, sourceIds: event.target.checked ? [...collectionDraft.sourceIds, source.id] : collectionDraft.sourceIds.filter((id) => id !== source.id) })} /> {source.name}</label>)}</div>
        <div className="policy-row"><button type="submit" disabled={busy || !collectionDraft.name.trim()}>{collectionDraft.id ? "Save collection" : "Create collection"}</button>{collectionDraft.id && <button type="button" className="btn-secondary" onClick={() => setCollectionDraft({ id: "", name: "", description: "", sourceIds: [] })}>Cancel</button>}</div>
      </form>
    </div>

    <h3 className="policy-heading">Audit export (SIEM)</h3>
    <form className="catalog-card" onSubmit={(event) => { event.preventDefault(); void savePolicies({ action: "update-siem", ...siem }, "Audit export saved."); }}>
      <div className="policy-row">
        <label>Webhook URL<input value={siem.webhookUrl} onChange={(event) => setSiem({ ...siem, webhookUrl: event.target.value })} placeholder="https://siem.example.com/ingest" /></label>
        <label>Signing secret<input type="password" value={siem.webhookSecret} onChange={(event) => setSiem({ ...siem, webhookSecret: event.target.value })} placeholder={state.siem.hasSecret ? "Saved (leave blank to keep)" : "Optional HMAC secret"} autoComplete="new-password" /></label>
        <label>Syslog target<input value={siem.syslog} onChange={(event) => setSiem({ ...siem, syslog: event.target.value })} placeholder="udp://syslog.local:514" /></label>
        <button type="submit" disabled={busy}>{busy ? <Loader2 size={14} className="spin" /> : "Save"}</button>
      </div>
      <p className="muted">{state.siem.webhookUrl || state.siem.syslog ? `Forwarding new audit events every 10 seconds. ${state.siem.pending} waiting.${state.siem.lastSentAt ? ` Last sent ${state.siem.lastSentAt} UTC.` : ""}` : "Not configured."}{state.siem.lastError ? ` Last error: ${state.siem.lastError}` : ""}</p>
    </form>

    <h3 className="policy-heading">Recent AI calls</h3>
    <p className="muted">Each model call made while answering, with the prompt version and outcome. The evidence sent is linked to the saved answer.</p>
    {state.traces.length === 0 ? <p className="muted">No AI calls yet.</p> : <div className="audit-table-wrap"><table className="audit-table">
      <thead><tr><th scope="col">When</th><th scope="col">Who</th><th scope="col">Purpose</th><th scope="col">Model</th><th scope="col">Prompt</th><th scope="col">Result</th></tr></thead>
      <tbody>{state.traces.map((trace) => <tr key={trace.id}>
        <td data-label="When" className="audit-muted"><span>{trace.created_at}</span></td>
        <td data-label="Who" className="audit-muted"><span>{trace.email ?? "system"}</span></td>
        <td data-label="Purpose"><span>{trace.purpose === "sql" ? "Write SQL" : "Answer"}</span></td>
        <td data-label="Model" className="audit-muted"><span>{trace.provider} · {trace.model}</span></td>
        <td data-label="Prompt" className="audit-muted"><span>{trace.prompt_version}</span></td>
        <td data-label="Result"><span>{trace.status === "ok" ? `OK · ${trace.latency_ms ?? 0} ms` : `Failed: ${trace.error ?? "error"}`}</span></td>
      </tr>)}</tbody>
    </table></div>}
  </>;
}
