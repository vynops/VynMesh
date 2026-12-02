"use client";

import { useEffect, useState } from "react";
import { Loader2, RefreshCw } from "lucide-react";
import { findAiProvider } from "@/lib/ai-providers";
import type { AiUsageSummary } from "@/lib/ai-usage";

function formatTokens(total: number, reported: number, requests: number) {
  if (requests > 0 && reported === 0) return "Unavailable";
  return `${total.toLocaleString()}${reported < requests ? "+" : ""}`;
}

export default function AiUsagePanel({ revision }: { revision: number }) {
  const [refresh, setRefresh] = useState(0);
  const [result, setResult] = useState<{ key: string; usage?: AiUsageSummary; error?: string } | null>(null);
  const key = `${revision}:${refresh}`;

  useEffect(() => {
    const controller = new AbortController();
    void fetch("/api/settings/ai-usage", { cache: "no-store", signal: controller.signal })
      .then(async (response) => {
        const data = await response.json();
        if (!response.ok) throw new Error(data.error ?? "Could not load AI usage.");
        return data as AiUsageSummary;
      })
      .then((usage) => { if (!controller.signal.aborted) setResult({ key, usage }); }, (reason: unknown) => {
        if (!controller.signal.aborted) setResult({ key, error: reason instanceof Error ? reason.message : "Could not load AI usage." });
      });
    return () => controller.abort();
  }, [key]);

  const loading = result?.key !== key;
  const usage = loading ? undefined : result?.usage;
  const missing = usage && (usage.allTime.promptReported < usage.allTime.requests ||
    usage.allTime.completionReported < usage.allTime.requests || usage.allTime.totalReported < usage.allTime.requests);
  const stats = usage && [
    ["Requests", usage.today.requests.toLocaleString()],
    ["Prompt Tokens", formatTokens(usage.today.promptTokens, usage.today.promptReported, usage.today.requests)],
    ["Completion Tokens", formatTokens(usage.today.completionTokens, usage.today.completionReported, usage.today.requests)],
    ["Tokens Today", formatTokens(usage.today.totalTokens, usage.today.totalReported, usage.today.requests)],
    ["All-time Tokens", formatTokens(usage.allTime.totalTokens, usage.allTime.totalReported, usage.allTime.requests)],
  ];

  return <section className="settings-card" aria-labelledby="ai-usage-heading">
    <div className="settings-card-heading">
      <div><h4 id="ai-usage-heading">Today&apos;s AI Usage</h4><p>Token usage is grouped by UTC date.</p></div>
      <button type="button" className="btn-secondary" onClick={() => setRefresh((value) => value + 1)} disabled={loading}>
        {loading ? <Loader2 size={14} className="spin" /> : <RefreshCw size={14} />} Refresh
      </button>
    </div>
    <p className="ai-usage-note">Provider-reported tokens for Ask AI and connection-test attempts since tracking began. Earlier usage is unavailable.</p>
    {loading ? <p className="muted" role="status">Loading usage…</p> : result?.error ? <p className="settings-error" role="alert">{result.error}</p> : usage && <>
      <div className="ai-usage-grid">{stats?.map(([label, value]) => <div className="ai-usage-stat" key={label}>
        <strong>{value}</strong><span>{label}</span>
      </div>)}</div>
      {missing && <p className="ai-usage-note">Some requests have incomplete usage, including failed requests. Unavailable means no tokens were reported; + indicates a partial total.</p>}
      <div>
        <h5 className="ai-usage-subheading">Last 7 days by model (UTC)</h5>
        {usage.last7DaysByModel.length === 0 ? <p className="ai-usage-note">No AI requests in the last 7 days.</p> :
          <ul className="ai-usage-list">{usage.last7DaysByModel.map((item) => <li key={JSON.stringify([item.date, item.provider, item.model])}>
            <span>{item.date} · {findAiProvider(item.provider)?.label ?? item.provider} / {item.model}</span>
            <span>{item.requests.toLocaleString()} req · {formatTokens(item.totalTokens, item.totalReported, item.requests)} tokens</span>
          </li>)}</ul>}
      </div>
    </>}
  </section>;
}
