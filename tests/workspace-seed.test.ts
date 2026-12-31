import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import { hashPassword, verifyPassword } from "../src/lib/passwords.ts";
import { seedWorkspaceOwner } from "../src/lib/workspace-seed.ts";

function createDatabase(withLegacyOwner: boolean) {
  const database = new Database(":memory:");
  database.exec(`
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
    database.prepare("insert into users (id, email, display_name, password_hash, must_change_password) values (?, ?, ?, null, 0)").run("user-demo", "demo@vynmesh.local", "Demo Analyst");
    database.prepare("insert into workspace_memberships values (?, ?, ?)").run("workspace-northstar", "user-demo", "owner");
  }
  return database;
}

test("renames the legacy owner and preserves the password after rotation", () => {
  const database = createDatabase(true);
  seedWorkspaceOwner(database);

  const owner = database.prepare("select email, display_name, password_hash, must_change_password from users where id = ?").get("user-demo") as { email: string; display_name: string; password_hash: string; must_change_password: number };
  assert.equal(owner.email, "owner@vynmesh.local");
  assert.equal(owner.display_name, "Mesh Owner");
  assert.equal(verifyPassword("changeme", owner.password_hash), true);
  assert.equal(owner.must_change_password, 1);
  assert.equal((database.prepare("select role from workspace_memberships where user_id = ?").get("user-demo") as { role: string }).role, "owner");

  const rotatedHash = hashPassword("a rotated owner password");
  database.prepare("update users set password_hash = ?, must_change_password = 0 where id = ?").run(rotatedHash, "user-demo");
  seedWorkspaceOwner(database);
  const updatedOwner = database.prepare("select password_hash, must_change_password from users where id = ?").get("user-demo") as { password_hash: string; must_change_password: number };
  assert.equal(verifyPassword("a rotated owner password", updatedOwner.password_hash), true);
  assert.equal(updatedOwner.must_change_password, 0);
  database.close();
});

test("fresh installs seed Mesh Owner with a forced password change", () => {
  const database = createDatabase(false);
  seedWorkspaceOwner(database);

  const owner = database.prepare("select email, display_name, password_hash, must_change_password from users where id = ?").get("user-demo") as { email: string; display_name: string; password_hash: string; must_change_password: number };
  assert.equal(owner.email, "owner@vynmesh.local");
  assert.equal(owner.display_name, "Mesh Owner");
  assert.equal(verifyPassword("changeme", owner.password_hash), true);
  assert.equal(owner.must_change_password, 1);
  database.close();
});
