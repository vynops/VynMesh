// Host-operator tool: authorizes workspace admins to approve updates. Owners are authorized by default.
// Run on the server from the app directory (or with VYNMESH_UPDATER_CONFIG set); it needs write access to data/vynmesh.db,
// or to the PostgreSQL database named by VYNMESH_DATABASE_URL.
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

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
const db = await openDatabase();
try {
  const hasTable = async () => !!(await db.get(db.postgres
    ? "select 1 as found from information_schema.tables where table_schema = current_schema() and table_name = 'update_approvers'"
    : "select 1 as found from sqlite_master where type = 'table' and name = 'update_approvers'"));
  const granted = async () => await hasTable() ? (await db.all("select user_id as id from update_approvers")).map((row) => row.id) : [];
  const members = (userId) => db.all("select workspace_id as \"workspaceId\", role, is_blocked as blocked from workspace_memberships where user_id = ?", [userId]);
  const findUser = (value) => db.get("select id, email from users where id = ? or lower(email) = lower(?)", [value, value]);

  if (action === "list") {
    const owners = await db.all("select u.email, m.workspace_id as \"workspaceId\" from workspace_memberships m join users u on u.id = m.user_id where m.role = 'owner' and m.is_blocked = 0");
    console.log("Owners (authorized by default):");
    for (const owner of owners) console.log(`  ${owner.email} [${owner.workspaceId}]`);
    console.log("Operator-authorized admins:");
    const ids = [...new Set([...await granted(), ...(config?.approverUserIds ?? [])])];
    if (!ids.length) console.log("  (none)");
    for (const id of ids) {
      const user = await db.get("select email from users where id = ?", [id]);
      const active = (await members(id)).some((m) => m.role === "admin" && !m.blocked);
      console.log(`  ${user?.email ?? "(unknown user)"} ${id}${active ? "" : "  ? inactive: not an unblocked admin"}`);
    }
    if (!config) console.log("Note: the updater is not configured on this host (VYNMESH_UPDATER_CONFIG is unset), so installation stays disabled.");
    await db.close();
    process.exit(0);
  }

  const user = await findUser(who);
  const memberships = user ? await members(user.id) : [];
  const operator = os.userInfo().username;
  if (action === "grant") {
    if (!user) throw new Error(`No user matches "${who}".`);
    if (memberships.some((m) => m.role === "owner" && !m.blocked)) { console.log(`${user.email} is an owner and is already authorized by default.`); process.exit(0); }
    if (!memberships.some((m) => m.role === "admin" && !m.blocked)) throw new Error(`${user.email} must be an unblocked admin before being authorized.`);
    if ((await granted()).includes(user.id)) { console.log(`${user.email} is already authorized.`); process.exit(0); }
    await db.run("create table if not exists update_approvers (user_id text primary key, granted_by text not null, granted_at text not null default current_timestamp)");
    await db.run("insert into update_approvers (user_id, granted_by) values (?, ?)", [user.id, `host operator ${operator}`]);
  } else {
    const id = user?.id ?? who;
    const inConfig = config?.approverUserIds.includes(id) ?? false;
    if (!(await granted()).includes(id) && !inConfig) { console.log(`${user?.email ?? who} is not an authorized update approver.`); process.exit(0); }
    if (await hasTable()) await db.run("delete from update_approvers where user_id = ?", [id]);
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
    await db.run("insert into audit_events (workspace_id, user_id, action, resource_type, resource_id, details) values (?, null, ?, 'user', ?, ?)",
      [workspaceId, label, user.id, JSON.stringify({ email: user.email, by: `host operator ${operator}` })]);
  }
  console.log(`${label}: ${user?.email ?? who}.`);
  if (action === "grant" && !config) console.log("Installation remains disabled until the updater is configured and enabled (see docs/UPDATER.md).");
} finally { await db.close(); }

/** Minimal query helper over the application database: PostgreSQL when VYNMESH_DATABASE_URL is set, else SQLite. */
async function openDatabase() {
  if (process.env.VYNMESH_DATABASE_URL) {
    const { default: pg } = await import("pg");
    const client = new pg.Client({ connectionString: process.env.VYNMESH_DATABASE_URL });
    await client.connect();
    const query = async (sql, params = []) => { let n = 0; return (await client.query(sql.replace(/\?/g, () => `$${++n}`), params)).rows; };
    return { postgres: true, all: query, get: async (sql, params) => (await query(sql, params))[0], run: query, close: () => client.end() };
  }
  const { default: Database } = await import("better-sqlite3");
  const sqlite = new Database(path.join(config?.root ?? process.cwd(), "data", "vynmesh.db"), { fileMustExist: true, readonly: action === "list" });
  return {
    postgres: false,
    all: async (sql, params = []) => sqlite.prepare(sql).all(...params),
    get: async (sql, params = []) => sqlite.prepare(sql).get(...params),
    run: async (sql, params = []) => sqlite.prepare(sql).run(...params),
    close: async () => sqlite.close(),
  };
}
