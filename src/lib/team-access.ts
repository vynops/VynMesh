import { addColumn } from "./sql/dialect.ts";
import type { Db } from "./sql/types.ts";

export type TeamRole = "owner" | "admin" | "analyst" | "viewer";

export async function migrateTeamMembershipBlocks(database: Db) {
  await addColumn(database, "workspace_memberships", "is_blocked", "integer not null default 0 check (is_blocked in (0,1))");
}

export async function findAccessibleMembership(database: Db, userId: string, workspaceId?: string) {
  type Membership = { workspace_id: string; role: TeamRole };
  return workspaceId
    ? await database.get<Membership>("select workspace_id, role from workspace_memberships where user_id = ? and workspace_id = ? and is_blocked = 0", [userId, workspaceId])
    : await database.get<Membership>("select workspace_id, role from workspace_memberships where user_id = ? and is_blocked = 0 order by workspace_id limit 1", [userId]);
}

export async function setTeamMemberBlocked(database: Db, workspaceId: string, actorId: string, userId: string, blocked: boolean) {
  await database.transaction(async () => {
    const actor = await database.get<{ role: TeamRole }>("select role from workspace_memberships where workspace_id = ? and user_id = ? and is_blocked = 0", [workspaceId, actorId]);
    if (!actor || (actor.role !== "owner" && actor.role !== "admin")) throw new Error("Team management requires an administrator role.");
    const current = await database.get<{ role: TeamRole; is_blocked: number }>("select role, is_blocked from workspace_memberships where workspace_id = ? and user_id = ?", [workspaceId, userId]);
    if (!current) throw new Error("Team member not found.");
    if (current.role === "owner" || current.role === "admin") throw new Error("Only non-admin members can be blocked or unblocked.");
    const blockedValue = blocked ? 1 : 0;
    if (current.is_blocked === blockedValue) return;
    await database.run("update workspace_memberships set is_blocked = ? where workspace_id = ? and user_id = ?", [blockedValue, workspaceId, userId]);
    await database.run("insert into audit_events (workspace_id, user_id, action, resource_type, resource_id, details) values (?, ?, ?, ?, ?, ?)", [workspaceId, actorId, blocked ? "Team member blocked" : "Team member unblocked", "user", userId, JSON.stringify({ isBlocked: blocked })]);
  });
}
