import assert from "node:assert/strict";
import test from "node:test";
import { execDdl } from "../src/lib/sql/dialect.ts";
import { createTestDb } from "./helpers/test-db.ts";
import { hashPassword, verifyPassword } from "../src/lib/passwords.ts";
import { seedWorkspaceOwner } from "../src/lib/workspace-seed.ts";

async function createDatabase(withLegacyOwner: boolean) {
  const database = await createTestDb();
  await execDdl(database, `
    create table users (
      id text primary key,
      email text not null unique,
      display_name text not null,
      password_hash text,
      must_change_password integer not null default 0
    );
    create table workspace_memberships (
      workspace_id text not null,
      user_id text not null,
      role text not null,
      primary key (workspace_id, user_id)
    );
  `);
  if (withLegacyOwner) {
    await database.run("insert into users (id, email, display_name, password_hash, must_change_password) values (?, ?, ?, null, 0)", ["user-demo", "demo@vynmesh.local", "Demo Analyst"]);
    await database.run("insert into workspace_memberships values (?, ?, ?)", ["workspace-northstar", "user-demo", "owner"]);
  }
  return database;
}

test("renames the legacy owner and preserves the password after rotation", async () => {
  const database = await createDatabase(true);
  await seedWorkspaceOwner(database);

  const owner = (await database.get<{ email: string; display_name: string; password_hash: string; must_change_password: number }>("select email, display_name, password_hash, must_change_password from users where id = ?", ["user-demo"]))!;
  assert.equal(owner.email, "owner@vynmesh.local");
  assert.equal(owner.display_name, "Mesh Owner");
  assert.equal(verifyPassword("changeme", owner.password_hash), true);
  assert.equal(owner.must_change_password, 1);
  assert.equal((await database.get<{ role: string }>("select role from workspace_memberships where user_id = ?", ["user-demo"]))!.role, "owner");

  const rotatedHash = hashPassword("a rotated owner password");
  await database.run("update users set password_hash = ?, must_change_password = 0 where id = ?", [rotatedHash, "user-demo"]);
  await seedWorkspaceOwner(database);
  const updatedOwner = (await database.get<{ password_hash: string; must_change_password: number }>("select password_hash, must_change_password from users where id = ?", ["user-demo"]))!;
  assert.equal(verifyPassword("a rotated owner password", updatedOwner.password_hash), true);
  assert.equal(updatedOwner.must_change_password, 0);
  await database.close();
});

test("fresh installs seed Mesh Owner with a forced password change", async () => {
  const database = await createDatabase(false);
  await seedWorkspaceOwner(database);

  const owner = (await database.get<{ email: string; display_name: string; password_hash: string; must_change_password: number }>("select email, display_name, password_hash, must_change_password from users where id = ?", ["user-demo"]))!;
  assert.equal(owner.email, "owner@vynmesh.local");
  assert.equal(owner.display_name, "Mesh Owner");
  assert.equal(verifyPassword("changeme", owner.password_hash), true);
  assert.equal(owner.must_change_password, 1);
  await database.close();
});
