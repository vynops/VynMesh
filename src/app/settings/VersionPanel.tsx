"use client";

import { useCallback, useEffect, useState } from "react";
import type { VersionInfo } from "@/lib/version-info";

const day = (value: string | null | undefined) => value ? new Date(value).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" }) : "";

export default function VersionPanel() {
  const [info, setInfo] = useState<VersionInfo | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const load = useCallback(async (refresh: boolean) => {
    setBusy(true);
    try {
      const response = await fetch(`/api/settings/version${refresh ? "?refresh=1" : ""}`, { cache: "no-store" });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error ?? "Version check failed.");
      setInfo(data); setError("");
    } catch (reason) { setError(reason instanceof Error ? reason.message : "Version check failed."); }
    finally { setBusy(false); }
  }, []);
  useEffect(() => { const timeout = setTimeout(() => void load(false), 0); return () => clearTimeout(timeout); }, [load]);
  const update = info?.update;
  const latest = info?.latest;
  const plural = (count: number) => `${count} commit${count === 1 ? "" : "s"}`;
  return <div className="settings-card updater-card">
    <div className="settings-card-heading">
      <div><h4>Version</h4><p>Installed build compared with the latest GitHub release.</p></div>
      <button type="button" className="btn-secondary" disabled={busy} onClick={() => void load(true)}>{busy ? "Checking…" : "Check GitHub now"}</button>
    </div>
    <p>Installed: <strong>{info?.installed.label ?? "…"}</strong>{info?.installed.committedAt ? ` · committed ${day(info.installed.committedAt)}` : ""}</p>
    <p>Latest release: {latest ? <><a href={latest.url} target="_blank" rel="noreferrer">{latest.tag}</a> · {day(latest.publishedAt)}</> : "unknown"}</p>
    {update?.state === "up-to-date" && <p>This installation is up to date.</p>}
    {update?.state === "newer" && <p>This installation is {plural(update.behindBy)} newer than the latest release.</p>}
    {update?.state === "available" && latest && <p><strong>Update available: {latest.tag}</strong> ({plural(update.aheadBy)} ahead of this installation). Ask your administrator to upgrade.</p>}
    {update?.state === "diverged" && latest && <p>This installation and {latest.tag} have diverged ({plural(update.aheadBy)} only in the release, {plural(update.behindBy)} only here). Ask your administrator to review before upgrading.</p>}
    {update && update.files.length > 0 && <details><summary>Changed files ({update.files.length})</summary><ul>{update.files.map((file) => <li key={file.name}>{file.name}{file.status !== "modified" ? ` (${file.status})` : ""}</li>)}</ul></details>}
    {info?.error && <p className="settings-error">{info.error}</p>}
    {error && <p className="settings-error">{error}</p>}
    {info && <p className="muted">Checked against github.com/{info.repository} at {new Date(info.checkedAt).toLocaleString()}.</p>}
  </div>;
}
