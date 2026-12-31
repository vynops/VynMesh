"use client";

import { useEffect, useState } from "react";
import type { CatalogSource } from "@/lib/catalog";

const roleLabels: Record<string, string> = { viewer: "Everyone", analyst: "Analysts+", admin: "Admins+", owner: "Owners", none: "Nobody" };

export default function CatalogPanel({ canEdit }: { canEdit: boolean }) {
  const [sources, setSources] = useState<CatalogSource[] | null>(null);
  const [filter, setFilter] = useState("");
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    fetch("/api/catalog", { cache: "no-store" })
      .then(async (response) => ({ ok: response.ok, result: await response.json() as { sources?: CatalogSource[]; error?: string } }))
      .then(({ ok, result }) => { if (!active) return; if (ok) setSources(result.sources ?? []); else setError(result.error ?? "Could not load the catalog."); })
      .catch(() => { if (active) setError("Could not load the catalog."); });
    return () => { active = false; };
  }, []);

  async function saveDescription(sourceId: string) {
    const response = await fetch("/api/catalog", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sourceId, description: drafts[sourceId] ?? "" }) });
    const result = await response.json() as { sources?: CatalogSource[]; error?: string };
    if (!response.ok) { setError(result.error ?? "Could not save the description."); return; }
    setSources(result.sources ?? []);
    setDrafts((current) => { const next = { ...current }; delete next[sourceId]; return next; });
  }

  const needle = filter.trim().toLowerCase();
  const visible = (sources ?? []).filter((source) => !needle || source.name.toLowerCase().includes(needle) || source.description.toLowerCase().includes(needle) || source.fields.some((field) => field.name.toLowerCase().includes(needle)));

  return <>
    <p className="intro">Every source you can read, what fields it holds, which look sensitive, and who may see them. Descriptions also help the AI write better queries.</p>
    {error && <p className="source-error">{error}</p>}
    <input className="catalog-filter" value={filter} onChange={(event) => setFilter(event.target.value)} placeholder="Filter by source, description, or field name" />
    {sources === null ? <p className="muted">Loading catalog…</p> : visible.length === 0 ? <p className="muted">No sources match.</p> : <div className="catalog-list">{visible.map((source) => <div className="catalog-card" key={source.id}>
      <div className="catalog-head"><strong>{source.name}</strong><span className="muted">{source.kind} · {source.status} · {source.records} records{source.restricted ? ` · ${source.restricted} restricted` : ""}{source.withAcl ? ` · ${source.withAcl} with item permissions` : ""}{source.lastUpdated ? ` · updated ${source.lastUpdated} UTC` : ""}</span></div>
      <div className="catalog-meta"><span>Access: {roleLabels[source.accessRole]}</span><span>Reveal masked: {roleLabels[source.unmaskRole]}</span>{source.domains.length > 0 && <span>Types: {source.domains.join(", ")}</span>}</div>
      {canEdit ? <div className="catalog-desc"><textarea value={drafts[source.id] ?? source.description} onChange={(event) => setDrafts({ ...drafts, [source.id]: event.target.value })} placeholder="Describe what this source contains and what its fields mean" maxLength={2000} />{drafts[source.id] !== undefined && drafts[source.id] !== source.description && <button type="button" onClick={() => void saveDescription(source.id)}>Save description</button>}</div> : source.description && <p className="catalog-text">{source.description}</p>}
      {source.fields.length > 0 && <div className="catalog-fields">{source.fields.map((field) => <span key={field.name} className={`field-chip${field.masked ? " masked" : field.sensitive ? " sensitive" : ""}`} title={field.masked ? "Masked" : field.sensitive ? "Looks sensitive and is not masked" : `${field.records} records`}>{field.name}{field.masked ? " · masked" : field.sensitive ? " · sensitive?" : ""}</span>)}</div>}
    </div>)}</div>}
  </>;
}
