import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import { completeInitialPasswordChange, createPasswordChangeToken } from "../src/lib/password-bootstrap.ts";
import { hashPassword, verifyPassword } from "../src/lib/passwords.ts";

function createDatabase() {
  const database = new Database(":memory:");
  database.exec(`
    create table workspaces (id text primary key);
    create table users (id text primary key, password_hash text, must_change_password integer not null);
    create table workspace_memberships (workspace_id text not null, user_id text not null, is_blocked integer not null default 0);
    create table password_change_tokens (token_hash text primary key, user_id text not null, workspace_id text not null, expires_at integer not null);
    insert into workspaces (id) values ('workspace-test');
    insert into users (id, password_hash, must_change_password) values ('user-test', '${hashPassword("changeme")}', 1);
    insert into workspace_memberships (workspace_id, user_id) values ('workspace-test', 'user-test');
  `);
  return database;
}

test("initial password-change token is single-use and updates the password", () => {
  const database = createDatabase();
  const token = createPasswordChangeToken(database, "user-test", "workspace-test", 1_000);
  const session = completeInitialPasswordChange(database, token, "a much stronger password", 1_001);

  assert.deepEqual(session, { userId: "user-test", workspaceId: "workspace-test" });
  const user = database.prepare("select password_hash, must_change_password from users where id = ?").get("user-test") as { password_hash: string; must_change_password: number };
  assert.equal(verifyPassword("a much stronger password", user.password_hash), true);
  assert.equal(user.must_change_password, 0);
  assert.equal(completeInitialPasswordChange(database, token, "another password", 1_002), null);
  database.close();
});

test("invalid and expired password-change tokens do not update the account", () => {
  const database = createDatabase();
  const token = createPasswordChangeToken(database, "user-test", "workspace-test", 1_000);

  assert.equal(completeInitialPasswordChange(database, "invalid-token", "a much stronger password", 1_001), null);
  assert.equal(completeInitialPasswordChange(database, token, "a much stronger password", 1_000 + 10 * 60_000), null);
  const user = database.prepare("select must_change_password from users where id = ?").get("user-test") as { must_change_password: number };
  assert.equal(user.must_change_password, 1);
  database.close();
});

test("blocked workspace members cannot complete initial password change", () => {
  const database = createDatabase();
  const token = createPasswordChangeToken(database, "user-test", "workspace-test", 1_000);
  database.prepare("update workspace_memberships set is_blocked = 1 where user_id = ?").run("user-test");

  assert.equal(completeInitialPasswordChange(database, token, "a much stronger password", 1_001), null);
  const user = database.prepare("select must_change_password from users where id = ?").get("user-test") as { must_change_password: number };
  assert.equal(user.must_change_password, 1);
  database.close();
});
