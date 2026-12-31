import { cookies } from "next/headers";
import { getDb } from "@/lib/db";
import { verifyPassword } from "@/lib/passwords";
import { SESSION_COOKIE, verifySessionToken } from "@/lib/session-token";
import { findAccessibleMembership, type TeamRole } from "@/lib/team-access";

export type Session = { userId: string; workspaceId: string; role: TeamRole; email?: string };
export type CurrentUser = { userId: string; email: string; name: string; workspaceId: string; role: Session["role"] };
export type AuthenticatedUser = CurrentUser & { mustChangePassword: boolean };

export async function authenticate(email: string, password: string) {
  const database = await getDb();
  const row = await database.get<{ id: string; email: string; display_name: string; password_hash: string | null; must_change_password: number }>("select id, email, display_name, password_hash, must_change_password from users where lower(email) = lower(?)", [email.trim()]);
  if (!row?.password_hash || !verifyPassword(password, row.password_hash)) return null;
  const membership = await findAccessibleMembership(database, row.id);
  if (!membership) return null;
  return { userId: row.id, email: row.email, name: row.display_name, workspaceId: membership.workspace_id, role: membership.role, mustChangePassword: row.must_change_password === 1 } satisfies AuthenticatedUser;
}

export async function requireSession(): Promise<Session> {
  const cookieStore = await cookies();
  const verified = verifySessionToken(cookieStore.get(SESSION_COOKIE)?.value);
  if (!verified) throw new Error("Authentication required.");
  const { userId, workspaceId } = verified;
  const row = await (await getDb()).get<{ role: Session["role"]; email: string }>("select m.role, u.email from workspace_memberships m join users u on u.id = m.user_id where m.user_id = ? and m.workspace_id = ? and m.is_blocked = 0 and u.must_change_password = 0", [userId, workspaceId]);
  if (!row) throw new Error("Workspace access denied.");
  return { userId, workspaceId, role: row.role, email: row.email };
}

export async function getCurrentUser(): Promise<CurrentUser> {
  const session = await requireSession();
  const row = await (await getDb()).get<{ email: string; display_name: string }>("select email, display_name from users where id = ?", [session.userId]);
  if (!row) throw new Error("User not found.");
  return { userId: session.userId, email: row.email, name: row.display_name, workspaceId: session.workspaceId, role: session.role };
}

export function canWrite(role: Session["role"]) {
  return role === "owner" || role === "admin" || role === "analyst";
}

export function canManageSources(role: Session["role"]) {
  return role === "owner" || role === "admin";
}
