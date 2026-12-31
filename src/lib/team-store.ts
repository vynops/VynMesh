import { getDb } from "@/lib/db";
import { hashPassword } from "@/lib/passwords";
import { tableExists } from "@/lib/sql/dialect";
import { setTeamMemberBlocked as setBlocked, type TeamRole } from "./team-access";

export type TeamMember = { userId: string; email: string; name: string; role: TeamRole; isBlocked: boolean; updateApprover: boolean };

export async function listTeamMembers(workspaceId: string): Promise<TeamMember[]> {
  const db = await getDb();
  const rows = await db.all<Omit<TeamMember, "isBlocked" | "updateApprover"> & { isBlocked: number }>("select u.id as userId, u.email, u.display_name as name, m.role, m.is_blocked as isBlocked from workspace_memberships m join users u on u.id = m.user_id where m.workspace_id = ? order by case m.role when 'owner' then 0 when 'admin' then 1 when 'analyst' then 2 else 3 end, u.display_name", [workspaceId]);
  // Grants are written by the host-operator script (npm run updater:approver); the table may not exist yet.
  const hasGrants = await tableExists(db, "update_approvers");
  const granted = new Set(hasGrants ? (await db.all<{ user_id: string }>("select user_id from update_approvers")).map((row) => row.user_id) : []);
  return rows.map(({ isBlocked, ...member }) => ({
    ...member,
    isBlocked: isBlocked === 1,
    updateApprover: isBlocked !== 1 && (member.role === "owner" || (member.role === "admin" && granted.has(member.userId))),
  }));
}

export async function addTeamMember(workspaceId: string, actorId: string, input: { email: string; name: string; role: TeamMember["role"]; password: string }) {
  const db = await getDb();
  const userId = `user-${crypto.randomUUID()}`;
  await db.run("insert into users (id, email, display_name, password_hash) values (?, ?, ?, ?)", [userId, input.email.trim().toLowerCase(), input.name.trim(), hashPassword(input.password)]);
  await db.run("insert into workspace_memberships (workspace_id, user_id, role) values (?, ?, ?)", [workspaceId, userId, input.role]);
  await db.run("insert into audit_events (workspace_id, user_id, action, resource_type, resource_id, details) values (?, ?, ?, ?, ?, ?)", [workspaceId, actorId, "Team member added", "user", userId, JSON.stringify({ role: input.role, email: input.email.trim().toLowerCase() })]);
}

export async function updateTeamMember(workspaceId: string, actorId: string, userId: string, input: { role: TeamMember["role"]; name?: string; email?: string; password?: string }) {
  const db = await getDb();
  const current = await db.get<{ role: TeamMember["role"] }>("select role from workspace_memberships where workspace_id = ? and user_id = ?", [workspaceId, userId]);
  if (!current) throw new Error("Team member not found.");
  if (current.role === "owner" && input.role !== "owner") await ensureOwnerRemains(workspaceId, userId);
  if (input.name?.trim() || input.email?.trim()) await db.run("update users set display_name = coalesce(nullif(?, ''), display_name), email = coalesce(nullif(?, ''), email) where id = ?", [input.name?.trim() ?? "", input.email?.trim().toLowerCase() ?? "", userId]);
  if (input.password?.trim()) await db.run("update users set password_hash = ? where id = ?", [hashPassword(input.password), userId]);
  await db.run("update workspace_memberships set role = ? where workspace_id = ? and user_id = ?", [input.role, workspaceId, userId]);
  await db.run("insert into audit_events (workspace_id, user_id, action, resource_type, resource_id, details) values (?, ?, ?, ?, ?, ?)", [workspaceId, actorId, "Team member updated", "user", userId, JSON.stringify({ role: input.role, name: input.name, email: input.email })]);
}

export async function removeTeamMember(workspaceId: string, actorId: string, userId: string) {
  const db = await getDb();
  const current = await db.get<{ role: TeamMember["role"] }>("select role from workspace_memberships where workspace_id = ? and user_id = ?", [workspaceId, userId]);
  if (!current) throw new Error("Team member not found.");
  if (current.role === "owner") await ensureOwnerRemains(workspaceId, userId);
  await db.run("delete from workspace_memberships where workspace_id = ? and user_id = ?", [workspaceId, userId]);
  await db.run("insert into audit_events (workspace_id, user_id, action, resource_type, resource_id, details) values (?, ?, ?, ?, ?, ?)", [workspaceId, actorId, "Team member removed", "user", userId, "{}"]);
}

export async function setTeamMemberBlocked(workspaceId: string, actorId: string, userId: string, blocked: boolean) {
  await setBlocked(await getDb(), workspaceId, actorId, userId, blocked);
}

async function ensureOwnerRemains(workspaceId: string, userId: string) {
  const owners = (await (await getDb()).get<{ count: number }>("select count(*) as count from workspace_memberships where workspace_id = ? and role = 'owner' and user_id != ?", [workspaceId, userId]))!;
  if (owners.count < 1) throw new Error("The workspace must keep at least one owner.");
}
