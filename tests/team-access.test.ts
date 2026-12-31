import assert from "node:assert/strict";
import test from "node:test";
import { execDdl } from "../src/lib/sql/dialect.ts";
import { createTestDb } from "./helpers/test-db.ts";
import { findAccessibleMembership, migrateTeamMembershipBlocks, setTeamMemberBlocked } from "../src/lib/team-access.ts";

async function createDatabase() {
  const database = await createTestDb();
  await execDdl(database, `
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

test("blocking removes workspace access and unblocking restores it", async () => {
  const database = await createDatabase();

  await setTeamMemberBlocked(database, "workspace-a", "admin", "analyst", true);
  assert.equal(await findAccessibleMembership(database, "analyst", "workspace-a"), undefined);
  assert.deepEqual(await findAccessibleMembership(database, "analyst"), { workspace_id: "workspace-b", role: "viewer" });

  await setTeamMemberBlocked(database, "workspace-a", "admin", "analyst", false);
  assert.deepEqual(await findAccessibleMembership(database, "analyst", "workspace-a"), { workspace_id: "workspace-a", role: "analyst" });
  assert.deepEqual(await database.all("select action from audit_events order by id"), [{ action: "Team member blocked" }, { action: "Team member unblocked" }]);
  await database.close();
});

test("owner and admin memberships cannot be blocked", async () => {
  const database = await createDatabase();

  await assert.rejects(async () => setTeamMemberBlocked(database, "workspace-a", "analyst", "analyst", true), /administrator role/);
  await assert.rejects(async () => setTeamMemberBlocked(database, "workspace-a", "admin", "admin", true), /non-admin members/);
  await assert.rejects(async () => setTeamMemberBlocked(database, "workspace-a", "admin", "owner", true), /non-admin members/);
  assert.deepEqual(await findAccessibleMembership(database, "admin", "workspace-a"), { workspace_id: "workspace-a", role: "admin" });
  const auditCount = (await database.get<{ count: number }>("select count(*) as count from audit_events"))!;
  assert.equal(auditCount.count, 0);
  await database.close();
});

test("existing memberships migrate to active and the migration is repeatable", async () => {
  const database = await createTestDb();
  await execDdl(database, `
    create table workspace_memberships (
      workspace_id text not null,
      user_id text not null,
      role text not null,
      primary key (workspace_id, user_id)
    );
    insert into workspace_memberships values ('workspace-a', 'analyst', 'analyst');
  `);

  await migrateTeamMembershipBlocks(database);
  await migrateTeamMembershipBlocks(database);

  assert.deepEqual(await findAccessibleMembership(database, "analyst", "workspace-a"), { workspace_id: "workspace-a", role: "analyst" });
  assert.equal((await database.get<{ is_blocked: number }>("select is_blocked from workspace_memberships where user_id = ?", ["analyst"]))!.is_blocked, 0);
  await database.close();
});
