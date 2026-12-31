"use client";

import { useEffect, useState } from "react";
import { Copy, KeyRound, Loader2 } from "lucide-react";
import type { ApiTokenInfo } from "@/lib/api-tokens";

async function call(body?: Record<string, unknown>) {
  const response = await fetch("/api/settings/tokens", body ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : { cache: "no-store" });
  const data = await response.json() as { tokens?: ApiTokenInfo[]; token?: string; error?: string };
  if (!response.ok) throw new Error(data.error ?? "Token request failed.");
  return data;
}

export default function ApiTokensPanel() {
  const [tokens, setTokens] = useState<ApiTokenInfo[] | null>(null);
  const [name, setName] = useState("");
  const [expiresInDays, setExpiresInDays] = useState(90);
  const [created, setCreated] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => { void call().then((data) => setTokens(data.tokens ?? []), (reason: unknown) => setError(reason instanceof Error ? reason.message : "Could not load tokens.")); }, []);
  async function run(body: Record<string, unknown>) {
    setBusy(true); setError("");
    try { const data = await call(body); setTokens(data.tokens ?? []); if (data.token) { setCreated(data.token); setName(""); } }
    catch (reason) { setError(reason instanceof Error ? reason.message : "Token request failed."); }
    finally { setBusy(false); }
  }

  return <div className="settings-card">
    <div className="settings-card-heading"><div><h4>API tokens</h4><p>Use a token for the REST API (<code>/api/v1</code>) and the MCP server (<code>/api/mcp</code>). A token acts as you, with your current role and data access.</p></div></div>
    {error && <div className="settings-error">{error}</div>}
    {created && <div className="token-created"><strong>Copy this token now. It will not be shown again.</strong><code>{created}</code><button type="button" className="btn-secondary" onClick={() => void navigator.clipboard.writeText(created)}><Copy size={14} /> Copy</button></div>}
    <form className="token-form" onSubmit={(event) => { event.preventDefault(); void run({ name, expiresInDays }); }}>
      <label>Name<input value={name} onChange={(event) => setName(event.target.value)} placeholder="e.g. Claude Desktop, reporting script" required maxLength={80} /></label>
      <label>Expires<select value={expiresInDays} onChange={(event) => setExpiresInDays(Number(event.target.value))}><option value={30}>In 30 days</option><option value={90}>In 90 days</option><option value={365}>In 1 year</option><option value={0}>Never</option></select></label>
      <button type="submit" className="btn-primary" disabled={busy || !name.trim()}>{busy ? <Loader2 size={14} className="spin" /> : <KeyRound size={14} />} Create token</button>
    </form>
    {tokens === null ? <p className="muted">Loading…</p> : tokens.length === 0 ? <p className="muted">No tokens yet.</p> : <div className="audit-table-wrap"><table className="audit-table">
      <thead><tr><th scope="col">Name</th><th scope="col">Token</th><th scope="col">Owner</th><th scope="col">Last used</th><th scope="col">Expires</th><th scope="col"><span className="sr-only">Actions</span></th></tr></thead>
      <tbody>{tokens.map((token) => <tr key={token.id}>
        <td data-label="Name"><span>{token.name}</span></td>
        <td data-label="Token" className="audit-muted"><span>{token.prefix}…</span></td>
        <td data-label="Owner" className="audit-muted"><span>{token.userEmail}</span></td>
        <td data-label="Last used" className="audit-muted"><span>{token.lastUsedAt ?? "Never"}</span></td>
        <td data-label="Expires" className="audit-muted"><span>{token.revoked ? "Revoked" : token.expiresAt ?? "Never"}</span></td>
        <td>{!token.revoked && <button type="button" className="btn-secondary" disabled={busy} onClick={() => { if (window.confirm(`Revoke "${token.name}"? Apps using it will stop working.`)) void run({ action: "revoke", tokenId: token.id }); }}>Revoke</button>}</td>
      </tr>)}</tbody>
    </table></div>}
  </div>;
}
