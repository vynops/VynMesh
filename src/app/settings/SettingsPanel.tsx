"use client";

import { useEffect, useState, type KeyboardEvent } from "react";
import { CheckCircle, Eye, EyeOff, Loader2, Save, ShieldCheck, XCircle } from "lucide-react";
import { AI_PROVIDERS } from "@/lib/ai-providers";
import UpdaterPanel from "./UpdaterPanel";
import VersionPanel from "./VersionPanel";
import AuditLogPanel from "./AuditLogPanel";
import AiUsagePanel from "./AiUsagePanel";
import ApiTokensPanel from "./ApiTokensPanel";

type Settings = { aiProvider: string; aiEndpoint: string; aiModel: string; aiSecretConfigured: boolean; aiEmbeddingModel: string; retentionDays: number };

const TABS = [
  { id: "ai", label: "AI provider", saves: true },
  { id: "workspace", label: "Workspace", saves: true },
  { id: "security", label: "Security", saves: false },
  { id: "audit", label: "Audit log", saves: false },
  { id: "tokens", label: "API tokens", saves: false },
  { id: "about", label: "About", saves: false },
] as const;
type TabId = (typeof TABS)[number]["id"];

export default function SettingsPanel() {
  const [tab, setTab] = useState<TabId>("ai");
  const [settings, setSettings] = useState<Settings | null>(null);
  const [apiKey, setApiKey] = useState("");
  const [showKey, setShowKey] = useState(false);
  const [testing, setTesting] = useState(false);
  const [usageRevision, setUsageRevision] = useState(0);
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    const fromHash = () => { const id = window.location.hash.slice(1); if (TABS.some((item) => item.id === id)) setTab(id as TabId); };
    fromHash();
    window.addEventListener("hashchange", fromHash);
    return () => window.removeEventListener("hashchange", fromHash);
  }, []);
  function selectTab(id: TabId) { setTab(id); window.history.replaceState(null, "", `#${id}`); }
  function tabKeys(event: KeyboardEvent, index: number) {
    const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (!step) return;
    const next = TABS[(index + step + TABS.length) % TABS.length].id;
    selectTab(next);
    document.getElementById(`settings-tab-${next}`)?.focus();
  }
  useEffect(() => { void fetch("/api/settings").then(async (response) => { const data = await response.json(); if (!response.ok) throw new Error(data.error); const knownProvider = AI_PROVIDERS.some((provider) => provider.id === data.aiProvider); setSettings({ ...data, aiProvider: knownProvider ? data.aiProvider : "custom" }); }).catch((reason: unknown) => setError(reason instanceof Error ? reason.message : "Could not load settings.")); }, []);
  function update<K extends keyof Settings>(key: K, value: Settings[K]) { setSettings((current) => current ? { ...current, [key]: value } : current); setSaved(false); }
  function selectProvider(providerId: string) { const provider = AI_PROVIDERS.find((item) => item.id === providerId) ?? AI_PROVIDERS[0]; setSettings((current) => current ? { ...current, aiProvider: provider.id, aiEndpoint: provider.endpoint ?? (current.aiProvider === "custom" ? current.aiEndpoint : ""), aiModel: provider.defaultModel || current.aiModel } : current); setSaved(false); setTestResult(null); }
  async function save() { if (!settings) return; setSaving(true); setError(""); try { const response = await fetch("/api/settings", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...settings, aiApiKey: apiKey }) }); const data = await response.json(); if (!response.ok) throw new Error(data.error); setSettings(data); setApiKey(""); setSaved(true); } catch (reason) { setError(reason instanceof Error ? reason.message : "Could not save settings."); } finally { setSaving(false); } }
  async function test() { if (!settings) return; setTesting(true); setTestResult(null); try { const response = await fetch("/api/settings/test", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ provider: settings.aiProvider, endpoint: settings.aiProvider === "custom" ? settings.aiEndpoint : undefined, model: settings.aiModel, apiKey }) }); const data = await response.json(); setTestResult({ ok: response.ok, message: data.message ?? data.error ?? "Connection test failed." }); } catch (reason) { setTestResult({ ok: false, message: reason instanceof Error ? reason.message : "Connection test failed." }); } finally { setTesting(false); setUsageRevision((value) => value + 1); } }

  if (!settings) return <section className="settings-page"><p>{error || "Loading settings…"}</p></section>;
  const saves = TABS.find((item) => item.id === tab)?.saves;
  return <section className="settings-page">
    <div className="settings-heading"><div><p className="settings-kicker">Admin</p><h3>Settings</h3><p>Configure how VynMesh answers questions for this workspace.</p></div>{saves && <button className="btn-primary" onClick={() => void save()} disabled={saving}>{saving ? <Loader2 size={15} className="spin" /> : <Save size={15} />} {saved ? "Saved" : "Save"}</button>}</div>
    <div className="settings-tabs" role="tablist" aria-label="Settings sections">
      {TABS.map((item, index) => <button key={item.id} id={`settings-tab-${item.id}`} type="button" role="tab" aria-selected={tab === item.id} aria-controls="settings-tabpanel" tabIndex={tab === item.id ? 0 : -1} className={tab === item.id ? "active" : ""} onClick={() => selectTab(item.id)} onKeyDown={(event) => tabKeys(event, index)}>{item.label}</button>)}
    </div>
    {error && <div className="settings-error">{error}</div>}
    <div id="settings-tabpanel" role="tabpanel" aria-labelledby={`settings-tab-${tab}`} className="settings-tabpanel">
    {tab === "ai" && <><div className="settings-card"><div className="settings-card-heading"><div><h4>AI provider</h4><p>Ask AI uses this provider after it finds evidence in your data.</p></div><span className="settings-status"><span /> Server-side</span></div>
      <label>Provider<select value={settings.aiProvider} onChange={(event) => selectProvider(event.target.value)}>{AI_PROVIDERS.map((provider) => <option key={provider.id} value={provider.id}>{provider.label}</option>)}</select></label>
      {settings.aiProvider === "custom" && <label>Endpoint URL<input value={settings.aiEndpoint} onChange={(event) => update("aiEndpoint", event.target.value)} placeholder="https://api.example.com/v1/chat/completions" /></label>}
      <label>Model name<input value={settings.aiModel} onChange={(event) => update("aiModel", event.target.value)} placeholder="Enter provider model ID" /></label>
            <label>Embedding model (optional)<input value={settings.aiEmbeddingModel ?? ""} onChange={(event) => update("aiEmbeddingModel", event.target.value)} placeholder="e.g. text-embedding-3-small ? leave empty for keyword search" /></label>
            <p className="muted">Enables semantic search using the same provider and API key. Requires an OpenAI-compatible /embeddings endpoint (not available for Anthropic or Groq). Changing it re-indexes your data in the background.</p>
      <label>API key<div className="secret-input"><input type={showKey ? "text" : "password"} value={apiKey} onChange={(event) => setApiKey(event.target.value)} placeholder={settings.aiSecretConfigured ? "Key saved. Enter a new key to replace it." : "Enter provider API key"} /><button type="button" onClick={() => setShowKey(!showKey)}>{showKey ? <EyeOff size={15} /> : <Eye size={15} />}</button></div></label>
      <div className="settings-actions"><button className="btn-secondary" onClick={() => void test()} disabled={testing || !apiKey}>{testing ? <Loader2 size={14} className="spin" /> : <CheckCircle size={14} />} Test</button>{testResult && <span className={testResult.ok ? "test-ok" : "test-fail"}>{testResult.ok ? <CheckCircle size={14} /> : <XCircle size={14} />} {testResult.message}</span>}</div>
          </div><AiUsagePanel revision={usageRevision} /></>}
          {tab === "workspace" && <div className="settings-card"><div className="settings-card-heading"><div><h4>Workspace</h4><p>Basic data lifecycle behavior for this workspace.</p></div></div><label>Keep audit and catalog data for (days)<input type="number" min="1" max="3650" value={settings.retentionDays} onChange={(event) => update("retentionDays", Number(event.target.value))} /></label><p className="muted">Answer retention, per-source purge rules and legal hold are enforced from the <a href="/policies">Policies</a> page.</p></div>}
          {tab === "security" && <div className="settings-card security-card"><div className="settings-card-heading"><div><h4>Security status</h4><p>Current protections applied to this workspace.</p></div></div><p><ShieldCheck size={16} /> PII redaction is enabled for ingested records.</p><p><ShieldCheck size={16} /> Connector credentials are encrypted at rest.</p><p><ShieldCheck size={16} /> Workspace settings require an administrator role.</p></div>}
          {tab === "audit" && <AuditLogPanel />}
          {tab === "tokens" && <ApiTokensPanel />}
    {tab === "about" && <><VersionPanel /><UpdaterPanel /></>}
    </div>
  </section>;
}
