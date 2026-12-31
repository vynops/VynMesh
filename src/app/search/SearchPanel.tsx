"use client";

import { useState } from "react";
import { Loader2, Search } from "lucide-react";
import type { SearchResult } from "@/lib/search";
import ScopeFilters, { emptyScope, scopePayload, type Scope } from "@/app/ScopeFilters";

const domainLabels: Record<string, string> = { structured: "Table", "semi-structured": "Event", unstructured: "Document" };

export default function SearchPanel({ sources }: { sources: Array<{ id: string; name: string; owner: string }> }) {
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState<Scope>(emptyScope);
  const [result, setResult] = useState<SearchResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function search(event: React.FormEvent) {
    event.preventDefault();
    if (!query.trim()) return;
    setBusy(true); setError("");
    try {
      const response = await fetch("/api/v1/search", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ query, limit: 25, ...scopePayload(scope) }) });
      const data = await response.json() as SearchResult & { error?: string };
      if (!response.ok) throw new Error(data.error ?? "Search failed.");
      setResult(data);
    } catch (searchError) { setError(searchError instanceof Error ? searchError.message : "Search failed."); }
    finally { setBusy(false); }
  }

  return <>
    <p className="intro">Find records across every source you can read. Results respect the same access rules and masking as Ask AI, with no AI involved.</p>
    <form onSubmit={search} className="ask-form big"><Search size={18} /><input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search names, ids, phrases…" /><button type="submit" disabled={busy}>{busy ? <Loader2 size={14} className="spin" /> : "Search"}</button></form>
    <ScopeFilters sources={sources} scope={scope} onChange={setScope} />
    {error && <p className="source-error">{error}</p>}
    {result && <p className="muted">{result.results.length} result{result.results.length === 1 ? "" : "s"} · {result.retrieval === "hybrid" ? "semantic + keyword" : "keyword"} search</p>}
    {result?.warnings.map((warning) => <span className="answer-warning" key={warning}>{warning}</span>)}
    {result && result.results.length === 0 && <p className="muted">Nothing matched. Try other words or remove filters.</p>}
    {result && result.results.length > 0 && <div className="catalog-list">{result.results.map((hit) => <div className="catalog-card" key={hit.recordId}>
      <div className="catalog-head"><strong>{hit.title}</strong><span className="muted">{hit.sourceName} · {domainLabels[hit.domain] ?? hit.domain}{hit.location ? ` · ${hit.location}` : ""}{hit.updatedAt ? ` · updated ${hit.updatedAt} UTC` : ""} · match {Math.round(hit.score)}%</span></div>
      <p className="catalog-text">{hit.excerpt}</p>
    </div>)}</div>}
  </>;
}
