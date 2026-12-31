import type { Db } from "./sql/types.ts";
import { hashPassword } from "./passwords.ts";

export async function seedWorkspaceOwner(database: Db) {
  const passwordHash = hashPassword("changeme");
  await database.run(`
    insert into users (id, email, display_name, password_hash, must_change_password)
    values (?, ?, ?, ?, 1)
    on conflict (id) do update set
      email = excluded.email,
      display_name = excluded.display_name,
      password_hash = case when users.email <> excluded.email or users.password_hash is null then excluded.password_hash else users.password_hash end,
      must_change_password = case when users.email <> excluded.email or users.password_hash is null then 1 else users.must_change_password end
  `, ["user-demo", "owner@vynmesh.local", "Mesh Owner", passwordHash]);
  await database.run("insert into workspace_memberships (workspace_id, user_id, role) values (?, ?, ?) on conflict (workspace_id, user_id) do nothing", ["workspace-northstar", "user-demo", "owner"]);
}
