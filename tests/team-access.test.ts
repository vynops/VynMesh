import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import { findAccessibleMembership, migrateTeamMembershipBlocks, setTeamMemberBlocked } from "../src/lib/team-access.ts";

function createDatabase() {
  const database = new Database(":memory:");
  database.exec(`
    create table workspace_memberships (
      workspace_id text not null,
      user_id text not null,
      role text not null,
      is_blocked integer not null default 0,
      primary key (workspace_id, user_id)
    );
    create table audit_events (
      id integer primary key autoincrement,
      workspace_id text not null,
      user_id text not null,
      action text not null,
      resource_type text not null,
      resource_id text not null,
      details text not null
    );
    insert into workspace_memberships values ('workspace-a', 'analyst', 'analyst', 0);
    insert into workspace_memberships values ('workspace-b', 'analyst', 'viewer', 0);
    insert into workspace_memberships values ('workspace-a', 'admin', 'admin', 0);
    insert into workspace_memberships values ('workspace-a', 'owner', 'owner', 0);
  `);
  return database;
}

test("blocking removes workspace access and unblocking restores it", () => {
  const database = createDatabase();

  setTeamMemberBlocked(database, "workspace-a", "admin", "analyst", true);
  assert.equal(findAccessibleMembership(database, "analyst", "workspace-a"), undefined);
  assert.deepEqual(findAccessibleMembership(database, "analyst"), { workspace_id: "workspace-b", role: "viewer" });

  setTeamMemberBlocked(database, "workspace-a", "admin", "analyst", false);
  assert.deepEqual(findAccessibleMembership(database, "analyst", "workspace-a"), { workspace_id: "workspace-a", role: "analyst" });
  assert.deepEqual(database.prepare("select action from audit_events order by id").all(), [{ action: "Team member blocked" }, { action: "Team member unblocked" }]);
  database.close();
});

test("owner and admin memberships cannot be blocked", () => {
  const database = createDatabase();

  assert.throws(() => setTeamMemberBlocked(database, "workspace-a", "analyst", "analyst", true), /administrator role/);
  assert.throws(() => setTeamMemberBlocked(database, "workspace-a", "admin", "admin", true), /non-admin members/);
  assert.throws(() => setTeamMemberBlocked(database, "workspace-a", "admin", "owner", true), /non-admin members/);
  assert.deepEqual(findAccessibleMembership(database, "admin", "workspace-a"), { workspace_id: "workspace-a", role: "admin" });
  const auditCount = database.prepare("select count(*) as count from audit_events").get() as { count: number };
  assert.equal(auditCount.count, 0);
  database.close();
});

test("existing memberships migrate to active and the migration is repeatable", () => {
  const database = new Database(":memory:");
  database.exec(`
    create table workspace_memberships (
      workspace_id text not null,
      user_id text not null,
      role text not null,
      primary key (workspace_id, user_id)
    );
    insert into workspace_memberships values ('workspace-a', 'analyst', 'analyst');
  `);

  migrateTeamMembershipBlocks(database);
  migrateTeamMembershipBlocks(database);

  assert.deepEqual(findAccessibleMembership(database, "analyst", "workspace-a"), { workspace_id: "workspace-a", role: "analyst" });
  assert.equal((database.prepare("select is_blocked from workspace_memberships where user_id = ?").get("analyst") as { is_blocked: number }).is_blocked, 0);
  database.close();
});
