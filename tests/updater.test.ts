import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile as execFileCallback } from "node:child_process";
import { promisify } from "node:util";
import { createServer } from "node:net";
import Database from "better-sqlite3";
import {
  approveCandidate, atomicJson, authorizeApprover, checkLatest, compareRelease, getJob, installationBlock, installed,
  lockState, packageRelease, readPackage, sha256, verifyCandidate,
  type Manifest, type UpdaterConfig,
} from "../src/lib/updater-core.ts";

const execFile = promisify(execFileCallback);
const worker = path.resolve("scripts", "updater-worker.mjs");
const keys = generateKeyPairSync("ed25519");
const privateKey = keys.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const publicKey = keys.publicKey.export({ type: "spki", format: "pem" }).toString();
const oldCommit = "a".repeat(40), newCommit = "b".repeat(40);
async function put(root: string, name: string, value: string) {
  const filename = path.join(root, ...name.split("/"));
  await fs.mkdir(path.dirname(filename), { recursive: true });
  await fs.writeFile(filename, value);
}
async function freePort() {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No test port.");
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return address.port;
}
async function fixture() {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "vynmesh-updater-test-"));
  const source = path.join(temp, "publisher"), root = path.join(temp, "application"), stateDir = path.join(temp, "state");
  await fs.mkdir(source); await fs.mkdir(root); await fs.mkdir(stateDir);
  const files: Record<string, string> = {
    "package.json": '{"name":"test"}', "package-lock.json": "{}",
    "src/lib/db.ts": "// unchanged database schema",
    "src/lib/updater-core.ts": "// immutable worker",
    "src/app/page.tsx": "old application", "public/deleted.svg": "old asset",
    "scripts/build.mjs": `
      import fs from "node:fs";
      import path from "node:path";
      const state = process.argv[2];
      if (fs.existsSync(path.join(state, "tamper"))) fs.writeFileSync("src/app/page.tsx", "concurrent edit");
      if (fs.existsSync(path.join(state, "fail-build"))) process.exit(9);
      fs.mkdirSync(".next", {recursive:true});
      const commit = fs.existsSync(path.join(state, "wrong-health")) ? "${"c".repeat(40)}" : process.env.VYNMESH_BUILD_COMMIT;
      fs.writeFileSync(".next/identity.json", JSON.stringify({commit}));
    `,
    "scripts/server.mjs": `
      import fs from "node:fs";
      import http from "node:http";
      const identity = JSON.parse(fs.readFileSync(".next/identity.json", "utf8"));
      const server = http.createServer((req,res) => {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({status:"ok", commit:identity.commit}));
      });
      server.listen(Number(process.argv[2]), "127.0.0.1");
      process.on("SIGTERM", () => server.close(() => process.exit(0)));
    `,
    "scripts/start.mjs": `
      import fs from "node:fs";
      import path from "node:path";
      import {spawn} from "node:child_process";
      const [state, port] = process.argv.slice(2);
      const identity = JSON.parse(fs.readFileSync(".next/identity.json", "utf8"));
      if (fs.existsSync(path.join(state, "fail-start")) && identity.commit === "${newCommit}") process.exit(7);
      const child = spawn(process.execPath, ["scripts/server.mjs", port], {detached:true, stdio:"ignore"});
      fs.writeFileSync(path.join(state, "service.pid"), String(child.pid));
      child.unref();
      let ready = false;
      for (let i=0;i<30;i++) {
        try { const r=await fetch("http://127.0.0.1:"+port); if(r.ok) {ready=true;break;} } catch {}
        await new Promise(r=>setTimeout(r,100));
      }
      if(!ready) process.exit(8);
    `,
    "scripts/stop.mjs": `
      import fs from "node:fs";
      import path from "node:path";
      const filename = path.join(process.argv[2], "service.pid");
      if (fs.existsSync(filename)) {
        const pid = Number(fs.readFileSync(filename, "utf8"));
        try { process.kill(pid, "SIGTERM"); } catch(e) { if(e.code !== "ESRCH") throw e; }
        fs.unlinkSync(filename);
        await new Promise(r=>setTimeout(r,500));
      }
    `,
  };
  for (const [name, value] of Object.entries(files)) { await put(source, name, value); await put(root, name, value); }
  const metadata = (commit: string, version: string): Omit<Manifest, "files" | "guards"> => ({
    protocol: 1, product: "vynmesh", commit, version, publishedAt: "2026-12-02T00:00:00.000Z",
    compatibility: { from: [oldCommit], dataCompatible: true, rollbackSafe: true, statement: "Fixture publisher confirms no schema or data changes." },
  });
  const baselineText = await packageRelease(source, Object.keys(files), metadata(oldCommit, "v1.0.0"), privateKey);
  const baseline = readPackage(baselineText, publicKey);
  await atomicJson(path.join(stateDir, "baseline.json"), { manifest: baseline.envelope.manifest, signature: baseline.envelope.signature });
  await put(root, ".next/identity.json", JSON.stringify({ commit: oldCommit }));
  await put(root, "data/client.db", "client data"); await put(root, ".env.local", "fixture-secret-sentinel");
  const members = new Database(path.join(root, "data", "vynmesh.db"));
  members.exec(`create table users (id text primary key, email text not null unique, display_name text not null);
    create table workspace_memberships (workspace_id text not null, user_id text not null, role text not null, is_blocked integer not null default 0, primary key (workspace_id, user_id));
    create table audit_events (id integer primary key autoincrement, workspace_id text not null, user_id text, action text not null, resource_type text not null, resource_id text, details text not null default '{}');`);
  for (const [id, role] of [["host-owner", "owner"], ["host-admin", "admin"], ["other-admin", "admin"], ["analyst", "analyst"]]) {
    members.prepare("insert into users values (?, ?, ?)").run(id, `${id}@example.invalid`, id);
    members.prepare("insert into workspace_memberships (workspace_id, user_id, role) values ('ws', ?, ?)").run(id, role);
  }
  members.close();
  await put(source, "src/app/page.tsx", "new application");
  await put(source, "public/added.svg", "new asset");
  await fs.unlink(path.join(source, "public", "deleted.svg"));
  const names = Object.keys(files).filter((name) => name !== "public/deleted.svg").concat("public/added.svg");
  const nextText = await packageRelease(source, names, metadata(newCommit, "v1.0.1"), privateKey);
  const port = await freePort();
  const config: UpdaterConfig = {
    root, stateDir, repository: "example/vynmesh", publicKey, enabled: true, approverUserIds: ["host-admin"],
    validation: { platform: process.platform, protocol: 1, evidence: "Disposable fixture test, not production-platform certification." },
    commands: {
      build: [process.execPath, "scripts/build.mjs", stateDir],
      start: [process.execPath, "scripts/start.mjs", stateDir, String(port)],
      stop: [process.execPath, "scripts/stop.mjs", stateDir],
    }, healthUrl: `http://127.0.0.1:${port}`, appOrigin: `http://127.0.0.1:${port}`,
  };
  const configFile = path.join(temp, "operator.json");
  await atomicJson(configFile, config);
  const run = () => execFile(process.execPath, [worker, "--once"], { env: { ...process.env, VYNMESH_UPDATER_CONFIG: configFile } });
  const start = () => execFile(config.commands.start[0], config.commands.start.slice(1), { cwd: root });
  const cleanup = async () => {
    await execFile(config.commands.stop[0], config.commands.stop.slice(1), { cwd: root });
    await fs.rm(temp, { recursive: true });
  };
  return { temp, source, root, stateDir, baseline, baselineText, nextText, metadata, names, config, configFile, run, start, cleanup };
}
test("signed package checksums, compatibility, guards and read-only diff", async () => {
  const f = await fixture();
  try {
    const next = readPackage(f.nextText, publicKey);
    const changes = await compareRelease(f.root, f.baseline.manifest, next.manifest);
    assert.deepEqual(changes, { added: ["public/added.svg"], changed: ["src/app/page.tsx"], deleted: ["public/deleted.svg"], conflicts: [], blockers: [] });
    assert.equal(await fs.readFile(path.join(f.root, "src", "app", "page.tsx"), "utf8"), "old application");
    const corrupted = JSON.parse(f.nextText); corrupted.files["src/app/page.tsx"] = Buffer.from("tampered").toString("base64");
    assert.throws(() => readPackage(JSON.stringify(corrupted), publicKey), /checksum/);
    const wrongKey = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }).toString();
    assert.throws(() => readPackage(f.nextText, wrongKey), /signature/);
    for (const name of ["package-lock.json", "src/lib/db.ts"]) {
      const manifest = structuredClone(next.manifest); manifest.guards[name] = sha256("changed");
      assert.ok((await compareRelease(f.root, f.baseline.manifest, manifest)).blockers.some((message) => message.includes(name)));
    }
    const noCompatibility = structuredClone(next.manifest); noCompatibility.compatibility.from = ["c".repeat(40)];
    assert.match((await compareRelease(f.root, f.baseline.manifest, noCompatibility)).blockers.join(), /compatibility/);
    const unsigned = JSON.parse(f.nextText); const m = JSON.parse(unsigned.manifest); m.compatibility.dataCompatible = false;
    unsigned.manifest = JSON.stringify(m); unsigned.signature = sign(null, Buffer.from(unsigned.manifest), privateKey).toString("base64");
    assert.throws(() => readPackage(JSON.stringify(unsigned), publicKey), /compatibility/);
    const protectedPackage = JSON.parse(f.nextText); const pm = JSON.parse(protectedPackage.manifest);
    pm.files["../data/client.db"] = sha256("bad"); protectedPackage.manifest = JSON.stringify(pm);
    protectedPackage.signature = sign(null, Buffer.from(protectedPackage.manifest), privateKey).toString("base64");
    assert.throws(() => readPackage(JSON.stringify(protectedPackage), publicKey), /unsafe/);
  } finally { await f.cleanup(); }
});
test("blocks missing baseline, local conflicts, approval bypass, disabled install, stale verification and concurrent lock", async () => {
  const f = await fixture();
  try {
    assert.match(installationBlock({ ...f.config, enabled: false })!, /disabled/);
    assert.match(installationBlock({ ...f.config, validation: undefined })!, /validation/);
    const job = await verifyCandidate(f.config, f.nextText);
    await assert.rejects(approveCandidate(f.config, job.id, "other-admin", "ws"), /Only workspace owners/);
    await assert.rejects(approveCandidate({ ...f.config, enabled: false }, job.id, "host-admin", "ws"), /disabled/);
    const unlock = await lockState(f.config);
    await assert.rejects(lockState(f.config), /locked/); await unlock();
    await put(f.root, "public/added.svg", "unowned client file");
    const conflict = await verifyCandidate(f.config, f.nextText);
    assert.ok(conflict.changes.conflicts.includes("public/added.svg"));
    await assert.rejects(approveCandidate(f.config, conflict.id, "host-admin", "ws"), /conflicts/);
    await fs.unlink(path.join(f.root, "public", "added.svg"));
    const expired = await verifyCandidate(f.config, f.nextText); expired.expiresAt = "2000-01-01T00:00:00Z";
    await atomicJson(path.join(f.stateDir, "status.json"), expired);
    await assert.rejects(approveCandidate(f.config, expired.id, "host-admin", "ws"), /expired/);
    await fs.unlink(path.join(f.stateDir, "baseline.json"));
    await assert.rejects(verifyCandidate(f.config, f.nextText), /ENOENT/);
    await atomicJson(path.join(f.stateDir, "status.json"), { phase: "approved" });
    await assert.rejects(getJob(f.config), /status is invalid/);
  } finally { await f.cleanup(); }
});
test("independent worker installs without Git and preserves client data, secrets and unchanged files", async () => {
  const f = await fixture();
  try {
    await f.start();
    const guardBefore = await fs.stat(path.join(f.root, "src", "lib", "db.ts"));
    const job = await verifyCandidate(f.config, f.nextText);
    await f.run(); assert.equal((await getJob(f.config))?.phase, "verified");
    await approveCandidate(f.config, job.id, "host-admin", "ws");
    await f.run();
    const result = await getJob(f.config);
    assert.equal(result?.phase, "installed", result?.error);
    assert.equal((await installed(f.config)).manifest.commit, newCommit);
    assert.equal(await fs.readFile(path.join(f.root, "src", "app", "page.tsx"), "utf8"), "new application");
    assert.equal(await fs.readFile(path.join(f.root, "public", "added.svg"), "utf8"), "new asset");
    await assert.rejects(fs.lstat(path.join(f.root, "public", "deleted.svg")), /ENOENT/);
    assert.equal(await fs.readFile(path.join(f.root, "data", "client.db"), "utf8"), "client data");
    assert.equal(await fs.readFile(path.join(f.root, ".env.local"), "utf8"), "fixture-secret-sentinel");
    assert.equal((await fs.stat(path.join(f.root, "src", "lib", "db.ts"))).mtimeMs, guardBefore.mtimeMs);
    assert.equal((await (await fetch(f.config.healthUrl)).json()).commit, newCommit);
    assert.equal((await getJob(f.config))?.approvedBy, "host-admin");
  } finally { await f.cleanup(); }
});
test("owners approve by default; admins need operator authorization; revocation stops the worker", async () => {
  const f = await fixture();
  const membership = (sql: string, ...args: string[]) => {
    const db = new Database(path.join(f.root, "data", "vynmesh.db")); try { db.prepare(sql).run(...args); } finally { db.close(); }
  };
  try {
    let job = await verifyCandidate(f.config, f.nextText);
    await assert.rejects(approveCandidate(f.config, job.id, "analyst", "ws"), /Only workspace owners/);
    await assert.rejects(approveCandidate(f.config, job.id, "host-owner", "other-workspace"), /Only workspace owners/);
    membership("update workspace_memberships set is_blocked = 1 where user_id = 'host-admin'");
    await assert.rejects(approveCandidate(f.config, job.id, "host-admin", "ws"), /Only workspace owners/);
    membership("update workspace_memberships set is_blocked = 0 where user_id = 'host-admin'");
    assert.equal((await approveCandidate(f.config, job.id, "host-admin", "ws")).approvedRole, "admin");
    await atomicJson(f.configFile, { ...f.config, approverUserIds: [] });
    await f.run().catch(() => undefined);
    const result = await getJob(f.config);
    assert.notEqual(result?.phase, "installed");
    assert.match(result?.error ?? "", /Only workspace owners/);
    assert.equal(await fs.readFile(path.join(f.root, "src", "app", "page.tsx"), "utf8"), "old application");

    job = await verifyCandidate(f.config, f.nextText);
    assert.equal((await approveCandidate({ ...f.config, approverUserIds: [] }, job.id, "host-owner", "ws")).approvedRole, "owner");
  } finally { await f.cleanup(); }
});
test("operator approver script grants and revokes admins only, with an audit entry", async () => {
  const f = await fixture();
  const script = path.resolve("scripts", "updater-approver.mjs");
  const unconfigured = Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== "VYNMESH_UPDATER_CONFIG"));
  // Without updater config the script works from the app directory; grants must not need updater setup.
  const run = (...args: string[]) => execFile(process.execPath, [script, ...args], { cwd: f.root, env: unconfigured });
  const runConfigured = (...args: string[]) => execFile(process.execPath, [script, ...args], { env: { ...process.env, VYNMESH_UPDATER_CONFIG: f.configFile } });
  const ids = async () => JSON.parse(await fs.readFile(f.configFile, "utf8")).approverUserIds;
  try {
    await assert.rejects(run("grant", "analyst@example.invalid"), /must be an unblocked admin/);
    assert.match((await run("grant", "host-owner@example.invalid")).stdout, /authorized by default/);
    assert.match((await run("grant", "OTHER-ADMIN@example.invalid")).stdout, /Installation remains disabled/);
    assert.match((await run("list")).stdout, /other-admin@example\.invalid other-admin/);
    assert.deepEqual(await ids(), ["host-admin"]);
    const job = await verifyCandidate(f.config, f.nextText);
    assert.equal((await approveCandidate({ ...f.config, approverUserIds: [] }, job.id, "other-admin", "ws")).approvedRole, "admin");
    await run("revoke", "other-admin");
    await assert.rejects(authorizeApprover({ ...f.config, approverUserIds: [] }, "other-admin", "ws"), /Only workspace owners/);
    await runConfigured("revoke", "host-admin");
    assert.deepEqual(await ids(), []);
    const db = new Database(path.join(f.root, "data", "vynmesh.db"), { readonly: true });
    try {
      const actions = (db.prepare("select action from audit_events where resource_id = 'other-admin' order by id").all() as Array<{ action: string }>).map((row) => row.action);
      assert.deepEqual(actions, ["Update approver authorized", "Update approver revoked"]);
    } finally { db.close(); }
  } finally { await f.cleanup(); }
});
for (const failure of ["fail-build", "fail-start", "wrong-health"]) {
  test(`independent worker restores application and build after ${failure}`, async () => {
    const f = await fixture();
    try {
      await f.start();
      await put(f.stateDir, failure, "fail");
      const job = await verifyCandidate(f.config, f.nextText);
      await approveCandidate(f.config, job.id, "host-admin", "ws"); await f.run();
      assert.equal((await getJob(f.config))?.phase, "rolled_back");
      if (failure === "wrong-health") assert.match((await getJob(f.config))?.error ?? "", /health check failed/);
      assert.equal((await installed(f.config)).manifest.commit, oldCommit);
      assert.equal(await fs.readFile(path.join(f.root, "src", "app", "page.tsx"), "utf8"), "old application");
      assert.equal((await (await fetch(f.config.healthUrl)).json()).commit, oldCommit);
      assert.equal(await fs.readFile(path.join(f.root, "public", "deleted.svg"), "utf8"), "old asset");
      await assert.rejects(fs.lstat(path.join(f.root, "public", "added.svg")), /ENOENT/);
    } finally { await f.cleanup(); }
  });
}
test("worker revalidates after approval; unsafe rollback retains manual recovery lock", async () => {
  const f = await fixture();
  try {
    let job = await verifyCandidate(f.config, f.nextText);
    await approveCandidate(f.config, job.id, "host-admin", "ws");
    await put(f.root, "src/app/page.tsx", "local edit"); await f.run();
    assert.equal((await getJob(f.config))?.phase, "failed");
    await put(f.root, "src/app/page.tsx", "old application");
    await f.start();
    await put(f.stateDir, "tamper", "yes"); await put(f.stateDir, "fail-build", "yes");
    job = await verifyCandidate(f.config, f.nextText);
    await approveCandidate(f.config, job.id, "host-admin", "ws"); await f.run();
    assert.equal((await getJob(f.config))?.phase, "manual_recovery");
    await assert.rejects(lockState(f.config), /locked/);
    assert.equal(await fs.readFile(path.join(f.root, "src", "app", "page.tsx"), "utf8"), "concurrent edit");
    assert.equal((await installed(f.config)).manifest.commit, oldCommit);
  } finally { await f.cleanup(); }
});
test("publisher CLI packages a real clean Git checkout with commit/date metadata", async () => {
  const f = await fixture();
  try {
    await put(f.source, "src/lib/updater-core.ts", await fs.readFile(path.resolve("src", "lib", "updater-core.ts"), "utf8"));
    await put(f.source, "scripts/package-release.mjs", await fs.readFile(path.resolve("scripts", "package-release.mjs"), "utf8"));
    await execFile("git", ["init", "--quiet"], { cwd: f.source });
    await execFile("git", ["add", "."], { cwd: f.source });
    await execFile("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--quiet", "-m", "Release fixture"], { cwd: f.source });
    const keyFile = path.join(f.temp, "fixture-signing.key");
    await fs.writeFile(keyFile, privateKey, { mode: 0o600 });
    const output = path.join(f.temp, "vynmesh-release.json");
    await execFile(process.execPath, ["scripts/package-release.mjs"], { cwd: f.source, env: {
      ...process.env, RELEASE_VERSION: "v1.2.3", RELEASE_COMPATIBLE_FROM: oldCommit,
      RELEASE_COMPATIBILITY_STATEMENT: "Fixture no data changes", RELEASE_DATA_COMPATIBLE: "true",
      RELEASE_ROLLBACK_SAFE: "true", RELEASE_SIGNING_KEY_FILE: keyFile, RELEASE_OUTPUT: output,
    } });
    const release = readPackage(await fs.readFile(output, "utf8"), publicKey);
    const commit = (await execFile("git", ["rev-parse", "HEAD"], { cwd: f.source })).stdout.trim();
    assert.equal(release.manifest.commit, commit);
    assert.ok(Number.isFinite(Date.parse(release.manifest.publishedAt)));
    assert.equal(release.manifest.version, "v1.2.3");
    assert.ok(release.manifest.guards["scripts/package-release.mjs"]);
    assert.ok(release.manifest.files["src/app/page.tsx"]);
  } finally { await f.cleanup(); }
});
test("pretty-printed packages retain their approved content digest", async () => {
  const f = await fixture();
  try {
    await f.start();
    const job = await verifyCandidate(f.config, JSON.stringify(JSON.parse(f.nextText), null, 2));
    await approveCandidate(f.config, job.id, "host-admin", "ws"); await f.run();
    assert.equal((await getJob(f.config))?.phase, "installed");
  } finally { await f.cleanup(); }
});
test("symlinked application paths are conflicts, not traversed", async (context) => {
  const f = await fixture();
  try {
    const link = path.join(f.root, "public");
    await fs.unlink(path.join(link, "deleted.svg")); await fs.rmdir(link);
    const outside = path.join(f.temp, "outside"); await fs.mkdir(outside);
    await put(outside, "deleted.svg", "old asset");
    try { await fs.symlink(outside, link, process.platform === "win32" ? "junction" : "dir"); }
    catch (error) {
      if (error instanceof Error && "code" in error && error.code === "EPERM") { context.skip("Symlink creation is unavailable on this host."); return; }
      throw error;
    }
    const job = await verifyCandidate(f.config, f.nextText);
    assert.ok(job.changes.conflicts.some((name) => name.includes("unsafe path")));
    await assert.rejects(approveCandidate(f.config, job.id, "host-admin", "ws"), /conflicts/);
    assert.equal(await fs.readFile(path.join(outside, "deleted.svg"), "utf8"), "old asset");
    await fs.unlink(link);
  } finally { await f.cleanup(); }
});
test("latest published release check validates GitHub metadata and records failed checks without permitting stale approval", async (context) => {
  const f = await fixture();
  try {
    let fail = false;
    context.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
      if (fail) return new Response("denied", { status: 403 });
      if (url.endsWith("/releases/latest")) return Response.json({
        draft: false, prerelease: false, tag_name: "v1.0.1",
        assets: [{ name: "vynmesh-release.json", id: 123, size: Buffer.byteLength(f.nextText) }],
      });
      assert.match(url, /\/releases\/assets\/123$/);
      assert.equal(new Headers(init.headers).get("Accept"), "application/octet-stream");
      return new Response(f.nextText);
    });
    const job = await checkLatest(f.config);
    assert.equal(job.release.commit, newCommit);
    fail = true;
    await assert.rejects(checkLatest(f.config), /HTTP 403/);
    const check = JSON.parse(await fs.readFile(path.join(f.stateDir, "check.json"), "utf8"));
    assert.equal(check.status, "failed");
    assert.match(check.error, /HTTP 403/);
    assert.equal((await getJob(f.config))?.id, job.id);
    await assert.rejects(approveCandidate(f.config, job.id, "host-admin", "ws"), /latest release check failed/);
  } finally { context.mock.restoreAll(); await f.cleanup(); }
});
