import { createHash, randomBytes } from "node:crypto";
import type Database from "better-sqlite3";

export type ApiTokenInfo = { id: string; name: string; prefix: string; userId: string; userEmail: string; createdAt: string; lastUsedAt: string | null; expiresAt: string | null; revoked: boolean };
export type TokenPrincipal = { userId: string; workspaceId: string; role: "owner" | "admin" | "analyst" | "viewer"; email: string; tokenId: string };

const TOKEN_PREFIX = "vm_";

export function hashToken(token: string) { return createHash("sha256").update(token).digest("hex"); }

/** The plaintext token is returned once; only its SHA-256 hash is stored. */
export function createApiToken(db: Database.Database, workspaceId: string, userId: string, name: string, expiresInDays = 0) {
  const label = name.trim().slice(0, 80);
  if (!label) throw new Error("Token name is required.");
  const token = `${TOKEN_PREFIX}${randomBytes(24).toString("base64url")}`;
  const id = `token-${crypto.randomUUID()}`;
  const days = Math.min(Math.max(Math.round(Number(expiresInDays) || 0), 0), 3650);
  const expiresAt = days > 0 ? new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 19).replace("T", " ") : null;
  db.prepare("insert into api_tokens (id, workspace_id, user_id, name, token_hash, prefix, expires_at) values (?, ?, ?, ?, ?, ?, ?)").run(id, workspaceId, userId, label, hashToken(token), token.slice(0, 10), expiresAt);
  db.prepare("insert into audit_events (workspace_id, user_id, action, resource_type, resource_id, details) values (?, ?, ?, ?, ?, ?)").run(workspaceId, userId, "API token created", "api_token", id, JSON.stringify({ name: label, expiresAt }));
  return { id, token, expiresAt };
}

/** Admins see every token in the workspace; other roles only their own. */
export function listApiTokens(db: Database.Database, workspaceId: string, userId: string, role: string): ApiTokenInfo[] {
  const all = role === "owner" || role === "admin";
  const rows = db.prepare(`select t.id, t.name, t.prefix, t.user_id, u.email, t.created_at, t.last_used_at, t.expires_at, t.revoked_at from api_tokens t join users u on u.id = t.user_id where t.workspace_id = ? ${all ? "" : "and t.user_id = ?"} order by t.created_at desc`)
    .all(...(all ? [workspaceId] : [workspaceId, userId])) as Array<{ id: string; name: string; prefix: string; user_id: string; email: string; created_at: string; last_used_at: string | null; expires_at: string | null; revoked_at: string | null }>;
  return rows.map((row) => ({ id: row.id, name: row.name, prefix: row.prefix, userId: row.user_id, userEmail: row.email, createdAt: row.created_at, lastUsedAt: row.last_used_at, expiresAt: row.expires_at, revoked: Boolean(row.revoked_at) }));
}

export function revokeApiToken(db: Database.Database, workspaceId: string, userId: string, role: string, tokenId: string) {
  const all = role === "owner" || role === "admin";
  const changed = db.prepare(`update api_tokens set revoked_at = datetime('now') where id = ? and workspace_id = ? and revoked_at is null ${all ? "" : "and user_id = ?"}`).run(...(all ? [tokenId, workspaceId] : [tokenId, workspaceId, userId])).changes;
  if (!changed) throw new Error("Token not found.");
  db.prepare("insert into audit_events (workspace_id, user_id, action, resource_type, resource_id, details) values (?, ?, ?, ?, ?, ?)").run(workspaceId, userId, "API token revoked", "api_token", tokenId, "{}");
}

/** Resolves a bearer token to its user's current membership, so role changes and blocks apply immediately. */
export function verifyApiToken(db: Database.Database, token: string | null | undefined): TokenPrincipal | null {
  if (!token?.startsWith(TOKEN_PREFIX) || token.length > 200) return null;
  const row = db.prepare("select t.id, t.workspace_id, t.user_id, m.role, u.email from api_tokens t join workspace_memberships m on m.user_id = t.user_id and m.workspace_id = t.workspace_id join users u on u.id = t.user_id where t.token_hash = ? and t.revoked_at is null and (t.expires_at is null or t.expires_at > datetime('now')) and m.is_blocked = 0")
    .get(hashToken(token)) as { id: string; workspace_id: string; user_id: string; role: TokenPrincipal["role"]; email: string } | undefined;
  if (!row) return null;
  db.prepare("update api_tokens set last_used_at = datetime('now') where id = ? and (last_used_at is null or last_used_at < datetime('now', '-1 minute'))").run(row.id);
  return { userId: row.user_id, workspaceId: row.workspace_id, role: row.role, email: row.email, tokenId: row.id };
}

export function bearerToken(request: Request) {
  const match = /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") ?? "");
  return match?.[1] ?? null;
}
