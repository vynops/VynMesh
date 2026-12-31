import { createHash, randomBytes } from "node:crypto";
import type { Db } from "./sql/types.ts";
import { hashPassword } from "./passwords.ts";

const TOKEN_TTL_MS = 10 * 60_000;

export async function createPasswordChangeToken(database: Db, userId: string, workspaceId: string, now = Date.now()) {
  const token = randomBytes(32).toString("base64url");
  await database.run("delete from password_change_tokens where user_id = ? or expires_at <= ?", [userId, now]);
  await database.run("insert into password_change_tokens (token_hash, user_id, workspace_id, expires_at) values (?, ?, ?, ?)", [createHash("sha256").update(token).digest("hex"), userId, workspaceId, now + TOKEN_TTL_MS]);
  return token;
}

export async function completeInitialPasswordChange(database: Db, token: string, password: string, now = Date.now()) {
  const tokenHash = createHash("sha256").update(token).digest("hex");
  return database.transaction(async () => {
    const row = await database.get<{ user_id: string; workspace_id: string }>("select t.user_id, t.workspace_id from password_change_tokens t join users u on u.id = t.user_id join workspace_memberships m on m.user_id = t.user_id and m.workspace_id = t.workspace_id and m.is_blocked = 0 where t.token_hash = ? and t.expires_at > ? and u.must_change_password = 1", [tokenHash, now]);
    if (!row) return null;
    const result = await database.run("update users set password_hash = ?, must_change_password = 0 where id = ? and must_change_password = 1", [hashPassword(password), row.user_id]);
    if (result.changes !== 1) return null;
    await database.run("delete from password_change_tokens where user_id = ?", [row.user_id]);
    return { userId: row.user_id, workspaceId: row.workspace_id };
  });
}
