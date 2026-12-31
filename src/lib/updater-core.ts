import { createHash, createPublicKey, randomUUID, sign, verify } from "node:crypto";
import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";

export const PACKAGE_LIMIT = 32 * 1024 * 1024;
const ASSET = "vynmesh-release.json";
const immutable = new Set([
  "package.json", "package-lock.json", "next.config.ts", "tsconfig.json",
  "eslint.config.mjs", "postcss.config.mjs", "src/lib/db.ts",
  "src/lib/team-access.ts", "src/lib/workspace-seed.ts", "src/lib/sample-data.ts",
  "src/lib/password-bootstrap.ts", "src/lib/updater-core.ts",
  "src/app/api/settings/updater/route.ts", "src/app/api/health/route.ts",
]);

export type Manifest = {
  protocol: 1; product: "vynmesh"; version: string; commit: string; publishedAt: string;
  compatibility: { from: string[]; dataCompatible: true; rollbackSafe: true; statement: string };
  files: Record<string, string>; guards: Record<string, string>;
};
export type Envelope = { manifest: string; signature: string };
export type ReleasePackage = Envelope & { files: Record<string, string> };
export type Changes = { added: string[]; changed: string[]; deleted: string[]; conflicts: string[]; blockers: string[] };
export type Job = {
  id: string; phase: string; updatedAt: string; expiresAt: string;
  release: Pick<Manifest, "version" | "commit" | "publishedAt">;
  digest: string; baselineDigest: string; changes: Changes;
  approvedBy?: string; approvedWorkspaceId?: string; approvedRole?: "owner" | "admin"; approvedAt?: string; error?: string;
};
export type UpdaterConfig = {
  root: string; stateDir: string; repository: string; publicKey: string;
  enabled: boolean; approverUserIds: string[];
  validation?: { platform: string; protocol: number; evidence: string };
  commands: { stop: string[]; build: string[]; start: string[] };
  healthUrl: string; appOrigin: string;
};

export function sha256(data: string | Buffer) {
  return createHash("sha256").update(data).digest("hex");
}
function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function safeName(name: string) {
  if (!/^[a-zA-Z0-9_@()[\]./-]+$/.test(name) || name.includes("\\") || name.split("/").some((part) =>
    !part || part.startsWith(".") || part.endsWith(".") ||
    /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)/i.test(part))) {
    throw new Error("Release contains an unsafe path.");
  }
}
export function pathKind(name: string): "application" | "guard" | "excluded" {
  safeName(name);
  const lower = name.toLowerCase();
  if ([...immutable].some((entry) => entry.toLowerCase() === lower) ||
    /^(scripts|db)\//.test(lower) || /(^|\/)migrations?(\/|[.-])/.test(lower)) return "guard";
  if (/^src\/(app|lib|types)\/.*\.(tsx?|jsx?|mjs|css)$/.test(name) ||
    /^public\/.*\.(svg|png|jpe?g|webp|ico|gif|woff2?)$/.test(name)) return "application";
  if (/^(src|public)\//.test(lower)) return "guard";
  return "excluded";
}
function hashMap(value: unknown, kind: "application" | "guard"): Record<string, string> {
  if (!object(value) || Object.keys(value).length > 10000) throw new Error("Invalid release file manifest.");
  const seen = new Set<string>();
  for (const [name, hash] of Object.entries(value)) {
    if (pathKind(name) !== kind || typeof hash !== "string" || !/^[a-f0-9]{64}$/.test(hash)) {
      throw new Error("Invalid or protected release path.");
    }
    const folded = name.toLowerCase();
    if (seen.has(folded)) throw new Error("Case-colliding release paths.");
    seen.add(folded);
  }
  return value as Record<string, string>;
}
export function readManifest(envelope: Envelope, publicKey: string): Manifest {
  if (!object(envelope) || typeof envelope.manifest !== "string" || typeof envelope.signature !== "string" ||
    Buffer.byteLength(envelope.manifest) > PACKAGE_LIMIT ||
    createPublicKey(publicKey).asymmetricKeyType !== "ed25519" ||
    !verify(null, Buffer.from(envelope.manifest), publicKey, Buffer.from(envelope.signature, "base64"))) {
    throw new Error("Release manifest signature is not trusted.");
  }
  const m: unknown = JSON.parse(envelope.manifest);
  if (!object(m) || m.protocol !== 1 || m.product !== "vynmesh" || typeof m.version !== "string" ||
    !/^v?\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(m.version) ||
    typeof m.commit !== "string" || !/^[a-f0-9]{40}$/.test(m.commit) ||
    typeof m.publishedAt !== "string" || !Number.isFinite(Date.parse(m.publishedAt)) ||
    !object(m.compatibility) || m.compatibility.dataCompatible !== true || m.compatibility.rollbackSafe !== true ||
    !Array.isArray(m.compatibility.from) || !m.compatibility.from.every((c) => typeof c === "string" && /^[a-f0-9]{40}$/.test(c)) ||
    typeof m.compatibility.statement !== "string" || !m.compatibility.statement.trim()) {
    throw new Error("Invalid release metadata or missing publisher-confirmed data/rollback compatibility.");
  }
  hashMap(m.files, "application");
  const guards = hashMap(m.guards, "guard");
  if (!["package.json", "package-lock.json", "src/lib/db.ts", "src/lib/updater-core.ts"].every((name) => guards[name])) {
    throw new Error("Release is missing required dependency, migration or updater guards.");
  }
  return m as Manifest;
}
export function readPackage(text: string, publicKey: string) {
  if (Buffer.byteLength(text) > PACKAGE_LIMIT) throw new Error("Release package exceeds size limit.");
  const p: ReleasePackage = JSON.parse(text);
  const manifest = readManifest(p, publicKey);
  if (!object(p.files) || Object.keys(p.files).length !== Object.keys(manifest.files).length) {
    throw new Error("Package inventory does not match manifest.");
  }
  for (const [name, hash] of Object.entries(manifest.files)) {
    const encoded = p.files[name];
    if (typeof encoded !== "string" || Buffer.from(encoded, "base64").toString("base64") !== encoded ||
      sha256(Buffer.from(encoded, "base64")) !== hash) throw new Error(`Package checksum failed: ${name}`);
  }
  return { envelope: p, manifest };
}
async function absent(filename: string) {
  try { await fs.lstat(filename); return false; }
  catch (error) { if (object(error) && error.code === "ENOENT") return true; throw error; }
}
async function checkedPath(root: string, name: string) {
  safeName(name);
  let current = root;
  const parts = name.split("/");
  for (let i = 0; i < parts.length; i++) {
    current = path.join(current, parts[i]);
    if (await absent(current)) continue;
    const stat = await fs.lstat(current);
    if (stat.isSymbolicLink() || (i < parts.length - 1 ? !stat.isDirectory() : !stat.isFile())) {
      throw new Error(`Non-regular or linked path: ${name}`);
    }
  }
  return current;
}
async function localHash(root: string, name: string) {
  const filename = await checkedPath(root, name);
  return await absent(filename) ? null : sha256(await fs.readFile(filename));
}
export async function compareRelease(root: string, baseline: Manifest, next: Manifest): Promise<Changes> {
  const result: Changes = { added: [], changed: [], deleted: [], conflicts: [], blockers: [] };
  if (next.commit === baseline.commit) result.blockers.push("This release is already installed.");
  if (!next.compatibility.from.includes(baseline.commit)) result.blockers.push("Publisher has not confirmed compatibility with the installed commit.");
  const guardNames = new Set([...Object.keys(baseline.guards), ...Object.keys(next.guards)]);
  for (const name of guardNames) {
    if (baseline.guards[name] !== next.guards[name]) result.blockers.push(`Dependency, migration or protected file changed: ${name}`);
  }
  for (const name of new Set([...Object.keys(baseline.files), ...Object.keys(next.files)])) {
    const oldHash = baseline.files[name], newHash = next.files[name];
    if (!oldHash) result.added.push(name);
    else if (!newHash) result.deleted.push(name);
    else if (oldHash !== newHash) result.changed.push(name);
    try {
      if (await localHash(root, name) !== (oldHash ?? null)) result.conflicts.push(name);
    } catch { result.conflicts.push(`${name} (unreadable or unsafe path)`); }
  }
  for (const [name, hash] of Object.entries(baseline.guards)) {
    try {
      if (await localHash(root, name) !== hash) result.conflicts.push(name);
    } catch { result.conflicts.push(`${name} (unreadable or unsafe path)`); }
  }
  return result;
}
export async function packageRelease(root: string, names: string[], metadata: Omit<Manifest, "files" | "guards">, privateKey: string) {
  const files: Record<string, string> = {}, guards: Record<string, string> = {}, payload: Record<string, string> = {};
  for (const name of [...names].sort()) {
    if (name.split("/").some((part) => part.startsWith("."))) continue;
    const kind = pathKind(name);
    if (kind === "excluded") continue;
    const bytes = await fs.readFile(await checkedPath(root, name));
    if (kind === "guard") guards[name] = sha256(bytes);
    else { files[name] = sha256(bytes); payload[name] = bytes.toString("base64"); }
  }
  const manifest = JSON.stringify({ ...metadata, files, guards });
  const envelope = { manifest, signature: sign(null, Buffer.from(manifest), privateKey).toString("base64"), files: payload };
  const text = JSON.stringify(envelope);
  readPackage(text, createPublicKey(privateKey).export({ type: "spki", format: "pem" }).toString());
  return text;
}
export async function loadConfig(): Promise<UpdaterConfig | null> {
  const filename = process.env.VYNMESH_UPDATER_CONFIG;
  if (!filename) return null;
  const config: UpdaterConfig = JSON.parse(await fs.readFile(filename, "utf8"));
  if (!path.isAbsolute(filename) || !object(config) || !path.isAbsolute(config.root) ||
    !path.isAbsolute(config.stateDir) || !/^[\w.-]+\/[\w.-]+$/.test(config.repository) ||
    typeof config.publicKey !== "string" || typeof config.enabled !== "boolean" ||
    !Array.isArray(config.approverUserIds) || !config.approverUserIds.every((id) => typeof id === "string" && id.length > 0) ||
    !object(config.commands) || !["stop", "build", "start"].every((key) =>
      Array.isArray(config.commands[key as keyof typeof config.commands]) &&
      config.commands[key as keyof typeof config.commands].length > 0 &&
      config.commands[key as keyof typeof config.commands].every((arg) => typeof arg === "string" && arg.length > 0))) {
    throw new Error("Invalid updater operator configuration.");
  }
  if (await fs.realpath(config.root) !== path.resolve(config.root) ||
    await fs.realpath(config.stateDir) !== path.resolve(config.stateDir)) throw new Error("Updater directories must not be symlinks.");
  for (const external of [filename, config.stateDir]) {
    const relative = path.relative(config.root, path.resolve(external));
    if (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative)) {
      throw new Error("Updater configuration and state must be outside the application.");
    }
  }
  const url = new URL(config.healthUrl);
  if (url.protocol !== "http:" || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
    url.username || url.password) throw new Error("Updater health URL must use loopback HTTP.");
  const origin = new URL(config.appOrigin);
  if (origin.origin !== config.appOrigin || origin.username || origin.password ||
    (origin.protocol !== "https:" && !(origin.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname)))) {
    throw new Error("Updater appOrigin must be an explicit HTTPS origin (or loopback HTTP for local testing).");
  }
  return config;
}
export function installationBlock(config: UpdaterConfig) {
  if (!config.enabled) return "Installation is disabled by the operator.";
  if (config.validation?.platform !== process.platform || config.validation.protocol !== 1 ||
    typeof config.validation.evidence !== "string" || !config.validation.evidence.trim()) {
    return "Target-platform installation, failure and rollback validation has not been recorded.";
  }
  return null;
}
export async function atomicJson(filename: string, value: unknown) {
  const temp = `${filename}.${randomUUID()}.tmp`;
  const file = await fs.open(temp, "wx", 0o600);
  try { await file.writeFile(JSON.stringify(value)); await file.sync(); } finally { await file.close(); }
  await fs.rename(temp, filename);
  if (process.platform !== "win32") {
    const directory = await fs.open(path.dirname(filename), "r");
    try { await directory.sync(); } finally { await directory.close(); }
  }
}
export async function lockState(config: UpdaterConfig) {
  const lock = path.join(config.stateDir, "lock");
  try { await fs.mkdir(lock, { mode: 0o700 }); }
  catch (error) {
    if (object(error) && error.code === "EEXIST") throw new Error("Updater is locked. An active worker or interrupted operation requires operator inspection.");
    throw error;
  }
  await atomicJson(path.join(lock, "owner.json"), { pid: process.pid, at: new Date().toISOString() });
  return async () => { await fs.unlink(path.join(lock, "owner.json")); await fs.rmdir(lock); };
}
export async function getJob(config: UpdaterConfig): Promise<Job | null> {
  const filename = path.join(config.stateDir, "status.json");
  if (await absent(filename)) return null;
  const job: unknown = JSON.parse(await fs.readFile(filename, "utf8"));
  if (!object(job) || typeof job.id !== "string" || !/^[a-f0-9-]{36}$/.test(job.id) ||
    typeof job.phase !== "string" || !["verified", "approved", "revalidating", "backing_up", "stopping",
      "applying", "building", "restarting", "health_checking", "installed", "rolling_back",
      "rolled_back", "failed", "manual_recovery"].includes(job.phase) ||
    typeof job.updatedAt !== "string" || !Number.isFinite(Date.parse(job.updatedAt)) ||
    typeof job.expiresAt !== "string" || !Number.isFinite(Date.parse(job.expiresAt)) ||
    typeof job.digest !== "string" || !/^[a-f0-9]{64}$/.test(job.digest) ||
    typeof job.baselineDigest !== "string" || !/^[a-f0-9]{64}$/.test(job.baselineDigest) ||
    !object(job.release) || typeof job.release.version !== "string" || typeof job.release.commit !== "string" ||
    !/^[a-f0-9]{40}$/.test(job.release.commit) || typeof job.release.publishedAt !== "string" ||
    !object(job.changes) || !["added", "changed", "deleted", "conflicts", "blockers"].every((key) =>
      object(job.changes) && Array.isArray(job.changes[key]) && job.changes[key].every((value: unknown) => typeof value === "string")) ||
    (job.approvedBy !== undefined && typeof job.approvedBy !== "string") ||
    (job.approvedWorkspaceId !== undefined && typeof job.approvedWorkspaceId !== "string")) {
    throw new Error("Durable updater status is invalid. Operator inspection is required.");
  }
  return job as Job;
}
async function saveJob(config: UpdaterConfig, job: Job, phase: string, error?: string) {
  job.phase = phase;
  job.updatedAt = new Date().toISOString();
  job.error = error;
  await atomicJson(path.join(config.stateDir, "status.json"), job);
}
export async function installed(config: UpdaterConfig) {
  const baseline: Envelope = JSON.parse(await fs.readFile(path.join(config.stateDir, "baseline.json"), "utf8"));
  return { baseline, manifest: readManifest(baseline, config.publicKey) };
}
async function githubJson(url: string) {
  const response = await fetch(url, {
    headers: { Accept: "application/vnd.github+json", ...(process.env.VYNMESH_RELEASE_TOKEN ? { Authorization: `Bearer ${process.env.VYNMESH_RELEASE_TOKEN}` } : {}) },
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) throw new Error(`GitHub release check failed (HTTP ${response.status}).`);
  return response;
}
export async function readLimitedText(response: Pick<Response, "body">, limit = PACKAGE_LIMIT) {
  if (!response.body) throw new Error("Request or release download returned an empty body.");
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > limit) throw new Error("Request or release download exceeds size limit.");
      chunks.push(Buffer.from(value));
    }
  } finally { await reader.cancel(); }
  return Buffer.concat(chunks).toString("utf8");
}
export async function latestPackage(config: UpdaterConfig) {
  const release = await (await githubJson(`https://api.github.com/repos/${config.repository}/releases/latest`)).json();
  if (!object(release) || release.draft !== false || release.prerelease !== false || !Array.isArray(release.assets)) {
    throw new Error("GitHub did not return a stable published release.");
  }
  const assets = release.assets.filter((a: unknown) => object(a) && a.name === ASSET);
  if (assets.length !== 1 || !object(assets[0]) || typeof assets[0].id !== "number" ||
    typeof assets[0].size !== "number" || assets[0].size > PACKAGE_LIMIT) throw new Error("Published release package is missing or invalid.");
  const response = await fetch(`https://api.github.com/repos/${config.repository}/releases/assets/${assets[0].id}`, {
    headers: { Accept: "application/octet-stream", ...(process.env.VYNMESH_RELEASE_TOKEN ? { Authorization: `Bearer ${process.env.VYNMESH_RELEASE_TOKEN}` } : {}) },
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) throw new Error(`Release download failed (HTTP ${response.status}).`);
  const text = await readLimitedText(response);
  if (readPackage(text, config.publicKey).manifest.version !== release.tag_name) throw new Error("Release tag does not match signed version.");
  return text;
}
const finalPhases = new Set(["verified", "failed", "installed", "rolled_back"]);
export async function verifyCandidate(config: UpdaterConfig, text: string): Promise<Job> {
  const previous = await getJob(config);
  if (previous && !finalPhases.has(previous.phase)) throw new Error("An approval, installation or manual recovery is already pending.");
  const { baseline, manifest: base } = await installed(config);
  const { manifest: next } = readPackage(text, config.publicKey);
  const changes = await compareRelease(config.root, base, next);
  const now = new Date();
  const job: Job = {
    id: randomUUID(), phase: "verified", updatedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + 15 * 60 * 1000).toISOString(),
    release: { version: next.version, commit: next.commit, publishedAt: next.publishedAt },
    digest: sha256(JSON.stringify(JSON.parse(text))), baselineDigest: sha256(baseline.manifest), changes,
  };
  await atomicJson(path.join(config.stateDir, "candidate.json"), JSON.parse(text));
  await saveJob(config, job, "verified");
  return job;
}
export async function checkLatest(config: UpdaterConfig) {
  const unlock = await lockState(config);
  try {
    const previous = await getJob(config);
    if (previous && !finalPhases.has(previous.phase)) throw new Error("An installation or recovery is pending.");
    try {
      const job = await verifyCandidate(config, await latestPackage(config));
      await atomicJson(path.join(config.stateDir, "check.json"), { status: "verified", at: job.updatedAt });
      return job;
    }
    catch (error) {
      await atomicJson(path.join(config.stateDir, "check.json"), {
        status: "failed", at: new Date().toISOString(),
        error: error instanceof Error ? error.message : "Release check failed.",
      });
      throw error;
    }
  } finally { await unlock(); }
}
/**
 * Owners may approve by default; admins only when the host operator grants them (update_approvers table,
 * or the legacy approverUserIds config list).
 * Reads the live membership so demotion, blocking or removal revokes pending approvals.
 */
/** Opens the application database (PostgreSQL when VYNMESH_DATABASE_URL is set). Loaded lazily so release packaging needs no native dependencies. */
async function openApproverDatabase(root: string) {
  if (process.env.VYNMESH_DATABASE_URL) {
    const { PostgresDb } = await import("./sql/postgres.ts");
    return new PostgresDb({ connectionString: process.env.VYNMESH_DATABASE_URL, max: 1 });
  }
  const { SqliteDb } = await import("./sql/sqlite.ts");
  return new SqliteDb(path.join(root, "data", "vynmesh.db"), { readonly: true });
}
export async function authorizeApprover(config: Pick<UpdaterConfig, "root" | "approverUserIds">, userId: string, workspaceId: string): Promise<"owner" | "admin"> {
  const db = await openApproverDatabase(config.root);
  try {
    const row = await db.get<{ role: string }>("select role from workspace_memberships where workspace_id = ? and user_id = ? and is_blocked = 0", [workspaceId, userId]);
    if (row?.role === "owner") return "owner";
    if (row?.role === "admin") {
      if (config.approverUserIds.includes(userId)) return "admin";
      const { tableExists } = await import("./sql/dialect.ts");
      if (await tableExists(db, "update_approvers") && await db.get("select 1 as found from update_approvers where user_id = ?", [userId])) return "admin";
    }
  } finally { await db.close(); }
  throw new Error("Only workspace owners, or admins authorized by the host operator, can approve host updates.");
}
export async function approveCandidate(config: UpdaterConfig, id: string, userId: string, workspaceId: string) {
  const unlock = await lockState(config);
  try {
    const blocker = installationBlock(config);
    if (blocker) throw new Error(blocker);
    const role = await authorizeApprover(config, userId, workspaceId);
    const checkFile = path.join(config.stateDir, "check.json");
    if (!await absent(checkFile) && JSON.parse(await fs.readFile(checkFile, "utf8")).status === "failed") {
      throw new Error("The latest release check failed. Verify again before approval.");
    }
    const job = await getJob(config);
    if (!job || job.id !== id || job.phase !== "verified" || Date.parse(job.expiresAt) <= Date.now()) {
      throw new Error("Verification is missing, superseded or expired. Verify again.");
    }
    if (job.changes.blockers.length || job.changes.conflicts.length) throw new Error("Release has blockers or local conflicts.");
    job.approvedBy = userId;
    job.approvedWorkspaceId = workspaceId;
    job.approvedRole = role;
    job.approvedAt = new Date().toISOString();
    await saveJob(config, job, "approved");
    return job;
  } finally { await unlock(); }
}
class CommandTimeout extends Error {}
async function runCommand(config: UpdaterConfig, argv: string[], log: string, commit?: string) {
  const output = await fs.open(log, "a", 0o600);
  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn(argv[0], argv.slice(1), {
        cwd: config.root, shell: false, stdio: ["ignore", output.fd, output.fd],
        env: { ...process.env, ...(commit ? { VYNMESH_BUILD_COMMIT: commit } : {}) },
        detached: process.platform !== "win32",
      });
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        if (process.platform === "win32") child.kill("SIGKILL");
        else if (child.pid) process.kill(-child.pid, "SIGKILL");
      }, 10 * 60 * 1000);
      child.once("error", (error) => { clearTimeout(timer); reject(error); });
      child.once("close", (code) => {
        clearTimeout(timer);
        if (code === 0 && !timedOut) resolve();
        else reject(timedOut ? new CommandTimeout("Updater command timed out.") : new Error(`Updater command failed (exit ${code}). See protected worker log.`));
      });
    });
  } finally { await output.close(); }
}
export async function verifyHealth(config: UpdaterConfig, commit: string) {
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      const response = await fetch(config.healthUrl, { signal: AbortSignal.timeout(3000), cache: "no-store" });
      const body: unknown = await response.json();
      if (response.ok && object(body) && body.status === "ok" && body.commit === commit) return;
    } catch { /* Retry transient connection failures during restart. */ }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error("Application health check failed or returned the wrong release commit.");
}
async function verifyStopped(config: UpdaterConfig) {
  for (let attempt = 0; attempt < 10; attempt++) {
    try { await fetch(config.healthUrl, { signal: AbortSignal.timeout(3000), cache: "no-store" }); }
    catch (error) {
      const cause = object(error) && object(error.cause) ? error.cause : null;
      if (cause?.code === "ECONNREFUSED" || (Array.isArray(cause?.errors) &&
        cause.errors.length && cause.errors.every((e: unknown) => object(e) && e.code === "ECONNREFUSED"))) return;
      throw new Error("Could not confirm the application stopped. Recovery requires operator inspection.");
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error("Application still responds after the stop command.");
}
async function copyRegularTree(source: string, target: string) {
  const stat = await fs.lstat(source);
  if (stat.isSymbolicLink()) throw new Error("Build backup contains a symlink.");
  if (stat.isDirectory()) {
    await fs.mkdir(target, { recursive: true, mode: 0o700 });
    for (const name of await fs.readdir(source)) await copyRegularTree(path.join(source, name), path.join(target, name));
  } else if (stat.isFile()) {
    await fs.copyFile(source, target);
    const file = await fs.open(target, "r+");
    try { await file.sync(); } finally { await file.close(); }
  }
  else throw new Error("Build backup contains a non-regular file.");
}
export async function installApproved(config: UpdaterConfig) {
  const unlock = await lockState(config);
  let keepLock = false;
  try {
    const job = await getJob(config);
    if (!job || job.phase !== "approved") return;
    const blocker = installationBlock(config);
    if (blocker) { await saveJob(config, job, "failed", blocker); return; }
    let stopped = false, modified = false, backedUp = false;
    const backup = path.join(config.stateDir, `backup-${job.id}`);
    const buildDir = path.join(config.root, ".next");
    let base: Manifest | undefined;
    let affected: string[] = [];
    let hadBuild = false;
    try {
      await saveJob(config, job, "revalidating");
      if (!job.approvedBy || !job.approvedWorkspaceId || Date.parse(job.expiresAt) <= Date.now()) {
        throw new Error("Installation approval is invalid or expired.");
      }
      await authorizeApprover(config, job.approvedBy, job.approvedWorkspaceId);
      const text = await fs.readFile(path.join(config.stateDir, "candidate.json"), "utf8");
      if (sha256(text) !== job.digest) throw new Error("Approved package changed.");
      const { envelope, manifest: next } = readPackage(text, config.publicKey);
      const current = await installed(config);
      base = current.manifest;
      if (sha256(current.baseline.manifest) !== job.baselineDigest) throw new Error("Installed baseline changed after verification.");
      const changes = await compareRelease(config.root, base, next);
      if (changes.blockers.length || changes.conflicts.length) throw new Error("Revalidation detected conflicts or protected changes.");
      affected = [...changes.added, ...changes.changed, ...changes.deleted];
      await saveJob(config, job, "backing_up");
      await fs.mkdir(backup, { mode: 0o700 });
      await atomicJson(path.join(backup, "baseline.json"), current.baseline);
      await atomicJson(path.join(backup, "inventory.json"), { affected, baseline: base.files, job });
      for (const name of affected) {
        if (!base.files[name]) continue;
        const destination = path.join(backup, "files", ...name.split("/"));
        await fs.mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
        await fs.copyFile(await checkedPath(config.root, name), destination);
        if (sha256(await fs.readFile(destination)) !== base.files[name]) throw new Error("Affected-file backup checksum failed.");
        const file = await fs.open(destination, "r+");
        try { await file.sync(); } finally { await file.close(); }
      }
      hadBuild = !await absent(buildDir);
      if (hadBuild) await copyRegularTree(buildDir, path.join(backup, "build"));
      backedUp = true;
      // A failed stop is ambiguous: don't write files or assume the old process is still healthy.
      stopped = true;
      await saveJob(config, job, "stopping");
      await runCommand(config, config.commands.stop, path.join(backup, "worker.log"));
      await verifyStopped(config);
      const afterStop = await compareRelease(config.root, base, next);
      if (afterStop.blockers.length || afterStop.conflicts.length) throw new Error("Files changed while stopping the application.");
      await saveJob(config, job, "applying");
      modified = true;
      for (const name of affected) {
        const destination = await checkedPath(config.root, name);
        if (!next.files[name]) await fs.unlink(destination);
        else {
          await fs.mkdir(path.dirname(destination), { recursive: true });
          await fs.writeFile(destination, Buffer.from(envelope.files[name], "base64"));
        }
      }
      await saveJob(config, job, "building");
      await runCommand(config, config.commands.build, path.join(backup, "worker.log"), next.commit);
      if ((await fs.lstat(buildDir)).isSymbolicLink()) throw new Error("Build directory is a symlink.");
      await saveJob(config, job, "restarting");
      await runCommand(config, config.commands.start, path.join(backup, "worker.log"));
      await saveJob(config, job, "health_checking");
      await verifyHealth(config, next.commit);
      // Commit the new baseline only after the new application is healthy.
      await atomicJson(path.join(config.stateDir, "baseline.json"), { manifest: envelope.manifest, signature: envelope.signature });
      await saveJob(config, job, "installed");
    } catch (error) {
      const message = error instanceof Error ? error.message : "Installation failed.";
      if (error instanceof CommandTimeout && process.platform === "win32") {
        keepLock = true;
        await saveJob(config, job, "manual_recovery", `${message} Windows child-process termination cannot be confirmed; inspect and stop descendants before recovery.`);
        return;
      }
      if (!stopped) { await saveJob(config, job, "failed", message); return; }
      try {
        if (!base || !backedUp) throw new Error("A complete backup is unavailable.");
        for (const [name, hash] of Object.entries(base.guards)) {
          if (await localHash(config.root, name) !== hash) throw new Error("Protected files changed; automatic recovery is unsafe.");
        }
        await saveJob(config, job, "rolling_back", message);
        await runCommand(config, config.commands.stop, path.join(backup, "worker.log"));
        await verifyStopped(config);
        if (modified) {
          const candidate = readPackage(await fs.readFile(path.join(config.stateDir, "candidate.json"), "utf8"), config.publicKey);
          for (const name of affected) {
            const hash = await localHash(config.root, name);
            if (hash !== (candidate.manifest.files[name] ?? null) && hash !== (base.files[name] ?? null)) {
              throw new Error("Concurrent file changes make rollback unsafe.");
            }
          }
          for (const name of affected) {
            const destination = await checkedPath(config.root, name);
            if (!base.files[name]) { if (!await absent(destination)) await fs.unlink(destination); }
            else {
              const bytes = await fs.readFile(path.join(backup, "files", ...name.split("/")));
              if (sha256(bytes) !== base.files[name]) throw new Error("Backup checksum failed.");
              await fs.mkdir(path.dirname(destination), { recursive: true });
              await fs.writeFile(destination, bytes);
            }
          }
          if (!await absent(buildDir)) {
            if ((await fs.lstat(buildDir)).isSymbolicLink()) throw new Error("Build directory became a symlink.");
            await fs.rm(buildDir, { recursive: true });
          }
          if (hadBuild) await copyRegularTree(path.join(backup, "build"), buildDir);
        }
        const savedBaseline: Envelope = JSON.parse(await fs.readFile(path.join(backup, "baseline.json"), "utf8"));
        readManifest(savedBaseline, config.publicKey);
        if (sha256(savedBaseline.manifest) !== job.baselineDigest) throw new Error("Backup baseline changed.");
        await atomicJson(path.join(config.stateDir, "baseline.json"), savedBaseline);
        await runCommand(config, config.commands.start, path.join(backup, "worker.log"));
        await verifyHealth(config, base.commit);
        await saveJob(config, job, "rolled_back", message);
      } catch {
        keepLock = true;
        await saveJob(config, job, "manual_recovery", `${message} Automatic recovery was unsafe or failed; retain the lock and inspect the backup and worker log.`);
      }
    }
  } finally { if (!keepLock) await unlock(); }
}
