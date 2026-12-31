"use client";

import { useCallback, useEffect, useState } from "react";
import type { Job } from "@/lib/updater-core";

type Status = {
  configured?: boolean; enabled: boolean; disabledReason?: string; error?: string;
  installed: { version: string; commit: string; publishedAt: string } | null;
  job?: Job | null; check?: { status: string; at: string; error?: string } | null;
  locked?: boolean; approver?: "owner" | "admin" | null;
};
export default function UpdaterPanel() {
  const [status, setStatus] = useState<Status | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [approval, setApproval] = useState("");
  const [password, setPassword] = useState("");
  const [checkedAt, setCheckedAt] = useState(0);
  const load = useCallback(async () => {
    try {
      const response = await fetch("/api/settings/updater", { cache: "no-store" });
      const data: Status = await response.json();
      setStatus(data);
      setCheckedAt(Date.now());
      if (!response.ok) throw new Error(data.error ?? "Updater status check failed.");
      setError("");
    } catch (reason) { setError(reason instanceof Error ? reason.message : "Updater status is unknown."); }
  }, []);
  useEffect(() => {
    const timeout = setTimeout(() => void load(), 0);
    const timer = setInterval(() => void load(), 5000);
    return () => { clearTimeout(timeout); clearInterval(timer); };
  }, [load]);
  async function act(action: "verify" | "approve") {
    setBusy(true); setError("");
    try {
      const response = await fetch("/api/settings/updater", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, id: status?.job?.id, approval, password: action === "approve" ? password : undefined }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error ?? "Update request failed.");
      setApproval(""); setPassword("");
      await load();
    } catch (reason) { setError(reason instanceof Error ? reason.message : "Update request failed."); }
    finally { setBusy(false); }
  }
  const job = status?.job;
  const releaseReady = status?.enabled && job?.phase === "verified" &&
    !job.changes.conflicts.length && !job.changes.blockers.length && Date.parse(job.expiresAt) > checkedAt &&
    status.check?.status !== "failed";
  const canApprove = releaseReady && Boolean(status?.approver);
  return <div className="settings-card updater-card">
    <div className="settings-card-heading"><div><h4>Signed release installation</h4><p>Signed GitHub releases, verified against this server&apos;s pinned key.</p></div></div>
    <p>Signed baseline: {status?.installed ? `${status.installed.version} (${status.installed.commit.slice(0, 12)}) · ${status.installed.publishedAt}` : "Not enrolled"}</p>
    <p>Installation: {status?.enabled ? "Operator enabled; individual approval required" : status?.disabledReason ?? "Disabled by default"}</p>
    <p className="muted">Verification never modifies application files. Client data, secrets, dependencies and configuration are not updated. Installation stops the app while building.</p>
    {status?.configured === false && <p>Signed installation is not configured on this server (VYNMESH_UPDATER_CONFIG is not set). Version information above is read from GitHub; upgrade manually.</p>}
    {status && status.configured !== false && <p>Update approval: {status.approver === "owner" ? "You can approve as workspace owner" : status.approver === "admin" ? "You can approve as an operator-authorized admin" : "Not authorized — owners only, or admins authorized by the host operator (npm run updater:approver)"}{status.approver && !status.enabled ? " once installation is enabled." : "."}</p>}
    {status?.error && <p className="settings-error">{status.error}</p>}
    {error && <p className="settings-error">{error}</p>}
    {status?.locked && <p>Updater lock held: an operation is active or interrupted. Operator inspection is required if progress stops.</p>}
    {status?.check?.status === "failed" && <p className="settings-error">Latest check failed: {status.check.error}. Previous verification is not a current release check.</p>}
    {!job && status?.configured !== false && <p>Latest signed release: not verified yet.</p>}
    <div className="updater-actions"><button type="button" className="btn-secondary" disabled={busy || !status?.installed} onClick={() => void act("verify")}>Check latest release</button><span className="muted">Read-only verification</span></div>
    {job && <>
      <p>Last verified release: {job.release.version} ({job.release.commit.slice(0, 12)}) · {job.release.publishedAt}</p>
      <p>Worker status: {job.phase} · {job.updatedAt}</p>
      {job.error && <p className="settings-error">{job.error}</p>}
      {(["added", "changed", "deleted", "conflicts", "blockers"] as const).map((kind) => <details key={kind}>
        <summary>{kind}: {job.changes[kind].length}</summary>
        <ul>{job.changes[kind].map((name) => <li key={name}>{name}</li>)}</ul>
      </details>)}
      <p>Approval expires: {job.expiresAt}. Data, secrets, configuration, dependencies and migrations are never installed by this updater.</p>
      {releaseReady && !status?.approver && <p>This release is ready, but your account is not authorized to approve host updates. Ask a workspace owner.</p>}
      {canApprove && <><label>Approve this exact release ({status?.approver === "owner" ? "workspace owner" : "authorized admin"})
        <input value={approval} onChange={(event) => setApproval(event.target.value)} placeholder="Type INSTALL THIS RELEASE" />
      </label><label>Current local administrator password<input type="password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} /></label>
        <button type="button" className="btn-primary" disabled={busy || approval !== "INSTALL THIS RELEASE" || !password} onClick={() => void act("approve")}>Approve installation of {job.release.version}</button></>}
    </>}
    <p className="muted">Check, verification and installation events are recorded in Settings &gt; Audit log.</p>
  </div>;
}
