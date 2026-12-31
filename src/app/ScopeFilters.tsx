"use client";

import { useEffect, useState } from "react";

export type Scope = { sourceId: string; domain: string; owner: string; collectionId: string; sinceDays: number };
export const emptyScope: Scope = { sourceId: "", domain: "", owner: "", collectionId: "", sinceDays: 0 };
type SourceOption = { id: string; name: string; owner: string };
type CollectionOption = { id: string; name: string };

const sinceOptions = [{ value: 0, label: "Any time" }, { value: 1, label: "Last 24 hours" }, { value: 7, label: "Last 7 days" }, { value: 30, label: "Last 30 days" }, { value: 365, label: "Last year" }];
const typeOptions = [{ value: "", label: "All types" }, { value: "structured", label: "Tables & databases" }, { value: "semi-structured", label: "Events & JSON" }, { value: "unstructured", label: "Documents" }];

/** Request fields understood by /api/mesh (investigate), /api/v1/search and /api/v1/ask. */
export function scopePayload(scope: Scope) {
  return { ...(scope.sourceId ? { sourceIds: [scope.sourceId] } : {}), ...(scope.domain ? { domains: [scope.domain] } : {}), ...(scope.owner ? { owner: scope.owner } : {}), ...(scope.collectionId ? { collectionId: scope.collectionId } : {}), ...(scope.sinceDays ? { sinceDays: scope.sinceDays } : {}) };
}

export default function ScopeFilters({ sources, scope, onChange }: { sources: SourceOption[]; scope: Scope; onChange: (scope: Scope) => void }) {
  const [collections, setCollections] = useState<CollectionOption[]>([]);
  useEffect(() => {
    let active = true;
    fetch("/api/collections", { cache: "no-store" }).then(async (response) => { if (response.ok && active) setCollections(((await response.json()) as { collections: CollectionOption[] }).collections); }).catch(() => undefined);
    return () => { active = false; };
  }, []);
  const owners = [...new Set(sources.map((source) => source.owner).filter(Boolean))].sort();
  const set = (patch: Partial<Scope>) => onChange({ ...scope, ...patch });
  return <div className="ask-filters">
    <label>Source<select value={scope.sourceId} onChange={(event) => set({ sourceId: event.target.value })}><option value="">All sources</option>{sources.map((source) => <option key={source.id} value={source.id}>{source.name}</option>)}</select></label>
    <label>Type<select value={scope.domain} onChange={(event) => set({ domain: event.target.value })}>{typeOptions.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}</select></label>
    {owners.length > 0 && <label>Owner<select value={scope.owner} onChange={(event) => set({ owner: event.target.value })}><option value="">Any owner</option>{owners.map((owner) => <option key={owner} value={owner}>{owner}</option>)}</select></label>}
    {collections.length > 0 && <label>Collection<select value={scope.collectionId} onChange={(event) => set({ collectionId: event.target.value })}><option value="">All collections</option>{collections.map((collection) => <option key={collection.id} value={collection.id}>{collection.name}</option>)}</select></label>}
    <label>Updated<select value={scope.sinceDays} onChange={(event) => set({ sinceDays: Number(event.target.value) })}>{sinceOptions.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}</select></label>
  </div>;
}
