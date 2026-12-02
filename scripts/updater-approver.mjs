// Host-operator tool: authorizes workspace admins to approve updates. Owners are authorized by default.
// Run on the server from the app directory (or with VYNMESH_UPDATER_CONFIG set); it needs write access to data/vynmesh.db.
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";

const [action, who] = process.argv.slice(2);
if (!["list", "grant", "revoke"].includes(action) || (action !== "list" && !who)) {
  console.error("Usage: npm run updater:approver -- list | grant <email|user-id> | revoke <email|user-id>");
  process.exit(2);
}
const configFile = process.env.VYNMESH_UPDATER_CONFIG;
let config = null;
if (configFile) {
  if (!path.isAbsolute(configFile)) throw new Error("VYNMESH_UPDATER_CONFIG must be an absolute filename.");
  config = JSON.parse(await fs.readFile(configFile, "utf8"));
  if (!config || !path.isAbsolute(config.root) || !path.isAbsolute(config.stateDir) ||
    !Array.isArray(config.approverUserIds) ||
    !config.approverUserIds.every((id) => typeof id === "string" && id.length > 0)) {
    throw new Error("Invalid updater operator configuration.");
  }
  for (const directory of [config.root, config.stateDir]) {
    if (await fs.realpath(directory) !== path.resolve(directory)) throw new Error("Updater directories must not be symlinks.");
  }
  const relative = path.relative(config.root, path.resolve(configFile));
  if (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative)) {
    throw new Error("Updater configuration must be outside the application.");
  }
}
// Admin authorizations live in the application database so they can be granted before the
// updater is configured. Granting never enables installation; that stays behind the operator config.
const db = new Database(path.join(config?.root ?? process.cwd(), "data", "vynmesh.db"), { fileMustExist: true, readonly: action === "list" });
try {
  const hasTable = () => !!db.prepare("select 1 from sqlite_master where type = 'table' and name = 'update_approvers'").get();
  const granted = () => hasTable() ? db.prepare("select user_id as id from update_approvers").all().map((row) => row.id) : [];
  const members = (userId) => db.prepare("select workspace_id as workspaceId, role, is_blocked as blocked from workspace_memberships where user_id = ?").all(userId);
  const findUser = (value) => db.prepare("select id, email from users where id = ? or lower(email) = lower(?)").get(value, value);

  if (action === "list") {
    const owners = db.prepare("select u.email, m.workspace_id as workspaceId from workspace_memberships m join users u on u.id = m.user_id where m.role = 'owner' and m.is_blocked = 0").all();
    console.log("Owners (authorized by default):");
    for (const owner of owners) console.log(`  ${owner.email} [${owner.workspaceId}]`);
    console.log("Operator-authorized admins:");
    const ids = [...new Set([...granted(), ...(config?.approverUserIds ?? [])])];
    if (!ids.length) console.log("  (none)");
    for (const id of ids) {
      const user = db.prepare("select email from users where id = ?").get(id);
      const active = members(id).some((m) => m.role === "admin" && !m.blocked);
      console.log(`  ${user?.email ?? "(unknown user)"} ${id}${active ? "" : "  ? inactive: not an unblocked admin"}`);
    }
    if (!config) console.log("Note: the updater is not configured on this host (VYNMESH_UPDATER_CONFIG is unset), so installation stays disabled.");
    process.exit(0);
  }

  const user = findUser(who);
  const memberships = user ? members(user.id) : [];
  const operator = os.userInfo().username;
  if (action === "grant") {
    if (!user) throw new Error(`No user matches "${who}".`);
    if (memberships.some((m) => m.role === "owner" && !m.blocked)) { console.log(`${user.email} is an owner and is already authorized by default.`); process.exit(0); }
    if (!memberships.some((m) => m.role === "admin" && !m.blocked)) throw new Error(`${user.email} must be an unblocked admin before being authorized.`);
    if (granted().includes(user.id)) { console.log(`${user.email} is already authorized.`); process.exit(0); }
    db.exec("create table if not exists update_approvers (user_id text primary key, granted_by text not null, granted_at text not null default current_timestamp)");
    db.prepare("insert into update_approvers (user_id, granted_by) values (?, ?)").run(user.id, `host operator ${operator}`);
  } else {
    const id = user?.id ?? who;
    const inConfig = config?.approverUserIds.includes(id) ?? false;
    if (!granted().includes(id) && !inConfig) { console.log(`${user?.email ?? who} is not an authorized update approver.`); process.exit(0); }
    if (hasTable()) db.prepare("delete from update_approvers where user_id = ?").run(id);
    if (inConfig) {
      // Legacy grants stored in the operator config are removed too, so revocation is complete.
      const raw = JSON.parse(await fs.readFile(configFile, "utf8"));
      raw.approverUserIds = raw.approverUserIds.filter((value) => value !== id);
      const temp = `${configFile}.${randomUUID()}.tmp`;
      const file = await fs.open(temp, "wx", 0o600);
      try { await file.writeFile(`${JSON.stringify(raw, null, 2)}\n`); await file.sync(); } finally { await file.close(); }
      await fs.rename(temp, configFile);
    }
  }

  const label = action === "grant" ? "Update approver authorized" : "Update approver revoked";
  for (const workspaceId of new Set(memberships.map((m) => m.workspaceId))) {
    db.prepare("insert into audit_events (workspace_id, user_id, action, resource_type, resource_id, details) values (?, null, ?, 'user', ?, ?)")
      .run(workspaceId, label, user.id, JSON.stringify({ email: user.email, by: `host operator ${operator}` }));
  }
  console.log(`${label}: ${user?.email ?? who}.`);
  if (action === "grant" && !config) console.log("Installation remains disabled until the updater is configured and enabled (see docs/UPDATER.md).");
} finally { db.close(); }
