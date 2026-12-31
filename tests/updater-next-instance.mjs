// Explicit opt-in integration harness; never uses the repository's data or a production service.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { createServer } from "node:net";
import { createRequire } from "node:module";
import path from "node:path";
import {
  atomicJson, getJob, installed, packageRelease, verifyCandidate, verifyHealth,
} from "../src/lib/updater-core.ts";
import { hashPassword } from "../src/lib/passwords.ts";

if (!process.argv.includes("--isolated-local-only")) throw new Error("Pass --isolated-local-only to acknowledge this is not production-platform certification.");
const repo = process.cwd();
const temp = await fs.mkdtemp(path.join(path.dirname(repo), ".vynmesh-next-test-"));
const root = path.join(temp, "app"), stateDir = path.join(temp, "state");
let service;
try {
  const disk = await fs.statfs(temp);
  if (disk.bavail * disk.bsize < 2 * 1024 ** 3) throw new Error("Insufficient temporary disk space for isolated Next build/backups.");
  await fs.mkdir(root); await fs.mkdir(stateDir);
  for (const name of ["src", "public", "scripts", "db"]) await fs.cp(path.join(repo, name), path.join(root, name), { recursive: true });
  const configs = ["package.json", "package-lock.json", "next.config.ts", "tsconfig.json", "postcss.config.mjs", "eslint.config.mjs", "AGENTS.md"];
  for (const name of configs) await fs.copyFile(path.join(repo, name), path.join(root, name));
  await fs.symlink(path.join(repo, "node_modules"), path.join(root, "node_modules"), process.platform === "win32" ? "junction" : "dir");
  async function namesIn(folder, prefix = "") {
    const names = [];
    for (const item of await fs.readdir(folder, { withFileTypes: true })) {
      const name = prefix ? `${prefix}/${item.name}` : item.name;
      if (item.isDirectory()) names.push(...await namesIn(path.join(folder, item.name), name));
      else names.push(name);
    }
    return names;
  }
  let names = configs.filter((name) => name !== "AGENTS.md");
  for (const name of ["src", "public", "scripts", "db"]) names.push(...await namesIn(path.join(root, name), name));
  const keys = generateKeyPairSync("ed25519");
  const privateKey = keys.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const publicKey = keys.publicKey.export({ type: "spki", format: "pem" }).toString();
  const first = "a".repeat(40), second = "b".repeat(40), third = "c".repeat(40);
  const metadata = (commit, version, from) => ({
    protocol: 1, product: "vynmesh", commit, version, publishedAt: new Date().toISOString(),
    compatibility: { from: [from], dataCompatible: true, rollbackSafe: true, statement: "Synthetic fixture: only static application assets change." },
  });
  const oldAsset = "public/updater-fixture.svg";
  await fs.writeFile(path.join(root, "public", "updater-fixture.svg"), "<svg />");
  names.push(oldAsset);
  const baselineText = await packageRelease(root, names, metadata(first, "v0.0.1", first), privateKey);
  const portProbe = createServer();
  await new Promise((resolve) => portProbe.listen(0, "127.0.0.1", resolve));
  const port = portProbe.address().port;
  await new Promise((resolve) => portProbe.close(resolve));
  const next = path.join(repo, "node_modules", "next", "dist", "bin", "next");
  const controller = path.join(stateDir, "service.mjs");
  await fs.writeFile(controller, `
    import fs from "node:fs";
    import path from "node:path";
    import {spawn, spawnSync} from "node:child_process";
    const [mode, root, state, next, port] = process.argv.slice(2);
    const pidFile = path.join(state, "service.pid");
    if (mode === "build") {
      if(fs.existsSync(path.join(state,"fail-build"))) process.exit(42);
      const result=spawnSync(process.execPath,[next,"build","--webpack"],{cwd:root,stdio:"inherit",env:{...process.env,NEXT_TELEMETRY_DISABLED:"1"}});
      if(result.error) throw result.error;
      process.exit(result.status ?? 1);
    }
    if (mode === "stop" && fs.existsSync(pidFile)) {
      const pid=Number(fs.readFileSync(pidFile,"utf8"));
      try {process.kill(pid,"SIGTERM");} catch(e) {if(e.code!=="ESRCH") throw e;}
      fs.unlinkSync(pidFile);
      await new Promise(r=>setTimeout(r,1000));
    }
    if (mode === "start") {
      const log=fs.openSync(path.join(state,"app.log"),"a",0o600);
      const child=spawn(process.execPath,[next,"start","-p",port,"-H","127.0.0.1"],{cwd:root,detached:true,stdio:["ignore",log,log]});
      child.once("error",e=>{throw e;});
      fs.writeFileSync(pidFile,String(child.pid));
      child.unref(); fs.closeSync(log);
      let ready=false;
      for(let i=0;i<60;i++){
        try {const r=await fetch("http://127.0.0.1:"+port+"/api/health");if(r.ok){ready=true;break;}}catch{}
        await new Promise(r=>setTimeout(r,500));
      }
      if(!ready) throw new Error("Isolated Next service failed to start; inspect protected fixture log.");
    }
  `, { mode: 0o600 });
  const command = (mode) => [process.execPath, controller, mode, root, stateDir, next, String(port)];
  async function run(argv, env = {}) {
    const log = await fs.open(path.join(stateDir, "validation.log"), "a", 0o600);
    try {
      await new Promise((resolve, reject) => {
        const child = spawn(argv[0], argv.slice(1), { cwd: root, env: { ...process.env, NEXT_TELEMETRY_DISABLED: "1", ...env }, stdio: ["ignore", log.fd, log.fd] });
        child.once("error", reject);
        child.once("close", (code) => code === 0 ? resolve() : reject(new Error(`Isolated command failed (${code}); inspect protected validation log.`)));
      });
    } finally { await log.close(); }
  }
  const config = {
    root, stateDir, repository: "example/vynmesh", publicKey, enabled: true, approverUserIds: ["fixture-admin"],
    validation: { platform: process.platform, protocol: 1, evidence: "Isolated synthetic local Next harness only." },
    commands: { stop: command("stop"), build: command("build"), start: command("start") },
    healthUrl: `http://127.0.0.1:${port}/api/health`, appOrigin: `http://127.0.0.1:${port}`,
  };
  service = command("stop");
  const configFile = path.join(temp, "operator.json");
  await atomicJson(configFile, config);
  const env = { VYNMESH_UPDATER_CONFIG: configFile };
  await run(command("build"), { ...env, VYNMESH_BUILD_COMMIT: first });
  await run(command("start"), env);
  await verifyHealth(config, first);
  const db = new (createRequire(path.join(repo, "package.json"))("better-sqlite3"))(path.join(root, "data", "vynmesh.db"));
  const workspace = db.prepare("select id from workspaces limit 1").get();
  const password = randomUUID();
  db.prepare("insert into users (id,email,display_name,password_hash,must_change_password) values (?,?,?,?,0)")
    .run("fixture-admin", "fixture-admin@example.invalid", "Fixture", hashPassword(password));
  db.prepare("insert into workspace_memberships (workspace_id,user_id,role) values (?,?,'owner')").run(workspace.id, "fixture-admin");
  db.close();
  // Provisioning tests the exact signed baseline, read-only local inventory and running build identity.
  const packageFile = path.join(temp, "baseline-release.json");
  await fs.writeFile(packageFile, baselineText, { mode: 0o600 });
  await atomicJson(configFile, { ...config, enabled: false });
  await run([process.execPath, path.join(root, "scripts", "updater-baseline.mjs"), packageFile, "--trust-installed-release"], env);
  await atomicJson(configFile, config);
  const url = `http://127.0.0.1:${port}/api/settings/updater`;
  const headers = { "Content-Type": "application/json", Origin: `http://127.0.0.1:${port}`, Cookie: `vynmesh_session=fixture-admin:${workspace.id}` };
  async function expectResponse(response, expected, stage) {
    const body = await response.json();
    assert.equal(response.status, expected, `${stage}: ${body.error ?? "unexpected response"}`);
  }
  assert.equal((await fetch(url)).status, 403);
  await expectResponse(await fetch(url, { headers }), 200, "authenticated status");
  const sentinel = path.join(root, ".env.client-fixture");
  await fs.writeFile(sentinel, "synthetic-secret-sentinel", { mode: 0o600 });
  const data = path.join(root, "data", "fixture-client.txt");
  await fs.writeFile(data, "synthetic client data");
  await fs.unlink(path.join(root, "public", "updater-fixture.svg"));
  await fs.writeFile(path.join(root, "public", "updater-added.svg"), "<svg><title>new</title></svg>");
  names = names.filter((name) => name !== oldAsset).concat("public/updater-added.svg");
  const newText = await packageRelease(root, names, metadata(second, "v0.0.2", first), privateKey);
  await fs.unlink(path.join(root, "public", "updater-added.svg"));
  await fs.writeFile(path.join(root, "public", "updater-fixture.svg"), "<svg />");
  let job = await verifyCandidate(config, newText);
  await expectResponse(await fetch(url, { method: "POST", headers: { ...headers, Origin: "https://untrusted.example.invalid" },
    body: JSON.stringify({ action: "approve", id: job.id, approval: "INSTALL THIS RELEASE", password }) }), 403, "cross-origin approval");
  let response = await fetch(url, { method: "POST", headers, body: JSON.stringify({ action: "approve", id: job.id, approval: "INSTALL THIS RELEASE", password: "incorrect-fixture-password" }) });
  await expectResponse(response, 403, "wrong password");
  response = await fetch(url, { method: "POST", headers, body: JSON.stringify({ action: "approve", id: job.id, approval: "INSTALL THIS RELEASE", password }) });
  await expectResponse(response, 200, "first approval");
  await run([process.execPath, path.join(root, "scripts", "updater-worker.mjs"), "--once"], env);
  assert.equal((await getJob(config)).phase, "installed");
  await verifyHealth(config, second);
  assert.equal((await installed(config)).manifest.commit, second);
  assert.equal(await fs.readFile(data, "utf8"), "synthetic client data");
  assert.equal(await fs.readFile(sentinel, "utf8"), "synthetic-secret-sentinel");
  const thirdText = await packageRelease(root, names, metadata(third, "v0.0.3", second), privateKey);
  job = await verifyCandidate(config, thirdText);
  response = await fetch(url, { method: "POST", headers, body: JSON.stringify({ action: "approve", id: job.id, approval: "INSTALL THIS RELEASE", password }) });
  await expectResponse(response, 200, "rollback test approval");
  await fs.writeFile(path.join(stateDir, "fail-build"), "inject failure");
  await run([process.execPath, path.join(root, "scripts", "updater-worker.mjs"), "--once"], env);
  assert.equal((await getJob(config)).phase, "rolled_back");
  await verifyHealth(config, second);
  console.log("PASS: isolated real Next builds, authenticated approval, no-Git worker installation and failed-build rollback. Not Ubuntu/PM2 certification.");
} catch (error) {
  console.error(error instanceof Error ? error.message : "Isolated Next validation failed.");
  // Print only diagnostic categories, never application logs, generated credentials or client rows.
  try {
    const text = await fs.readFile(path.join(stateDir, "validation.log"), "utf8");
    for (const marker of ["Failed to compile", "Module not found", "Type error", "Build error", "EPERM", "ENOENT", "ECONNREFUSED"]) {
      if (text.includes(marker)) console.error(`Diagnostic category: ${marker}`);
    }
    for (const line of text.split("\n").filter((line) => line.startsWith("Module not found:")).slice(0, 5)) console.error(line);
  } catch { console.error("Validation log is unavailable."); }
  process.exitCode = 1;
} finally {
  if (service) {
    const result = spawnSync(service[0], service.slice(1), { stdio: "ignore" });
    if (result.error || result.status !== 0) throw new Error("Fixture service cleanup failed; operator inspection required.");
  }
  await fs.rm(temp, { recursive: true });
}
