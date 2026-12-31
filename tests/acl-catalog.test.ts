import assert from "node:assert/strict";
import test from "node:test";
import { buildCatalog } from "../src/lib/catalog.ts";
import { graphPermissionPrincipals, readS3Source } from "../src/lib/connector-adapters.ts";
import { recordPrincipals } from "../src/lib/governance.ts";
import { S3LakeStorage } from "../src/lib/lake-storage.ts";
import { hybridSearch } from "../src/lib/retrieval.ts";
import { encryptConfig } from "../src/lib/secrets.ts";
import { revealMaskedRecord } from "../src/lib/unmask.ts";
import { addSource, createIndexDb, doc, ingest } from "./helpers/index-db.ts";

process.env.CONNECTOR_CONFIG_KEY ??= "test-connector-key";

test("record ACLs hide items from users who are not listed, but not from admins", async () => {
  const db = await createIndexDb();
  await addSource(db, "docs");
  await ingest(db, "docs", [{ ...doc("secret.txt", "Merger plan for project falcon"), allowedPrincipals: ["Alice@Example.com"] }, doc("open.txt", "Public note about project falcon")]);
  const search = async (role: string, email?: string) => (await hybridSearch(db, { workspaceId: "ws", question: "project falcon", filters: { principals: recordPrincipals(role, email) } })).map((chunk) => chunk.title).sort();
  assert.deepEqual(await search("viewer", "bob@example.com"), ["open.txt"]);
  assert.deepEqual(await search("viewer", "alice@example.com"), ["open.txt", "secret.txt"]);
  assert.deepEqual(await search("admin"), ["open.txt", "secret.txt"]);
});

test("Graph permissions map to user emails, groups, and org-wide links", () => {
  const principals = graphPermissionPrincipals([
    { grantedToV2: { user: { email: "Alice@Example.com" } } },
    { grantedToIdentitiesV2: [{ group: { email: "finance@example.com" } }, { user: { displayName: "No email" } }] },
    { link: { scope: "organization" } },
  ]);
  assert.deepEqual(principals.sort(), ["*", "alice@example.com", "group:finance@example.com"]);
});

test("S3 reader copies an ACL tag onto records", async () => {
  const client = { async send(command: { constructor: { name: string }; input: { Key?: string } }) {
    if (command.constructor.name === "ListObjectsV2Command") return { Contents: [{ Key: "a.txt", Size: 5 }] };
    if (command.constructor.name === "GetObjectTaggingCommand") return { TagSet: [{ Key: "vynmesh-acl", Value: "alice@example.com, bob@example.com" }] };
    return { Body: { transformToByteArray: async () => new TextEncoder().encode("hello") } };
  } };
  const records = await readS3Source({ bucket: "b", aclTagKey: "vynmesh-acl" }, client);
  assert.deepEqual(records[0].allowedPrincipals, ["alice@example.com", "bob@example.com"]);
});

test("revealing masked values needs the unmask role and a reason, and is audited", async () => {
  const db = await createIndexDb();
  await addSource(db, "hr");
  await ingest(db, "hr", [doc("emp-1", "name: Ann. salary: [masked]")]);
  await db.run("update sources set unmask_role = 'admin' where id = 'hr'");
  await db.run("update catalog_records set masked_original = ? where source_id = 'hr'", [encryptConfig({ title: "emp-1", content: "name: Ann. salary: 90000" })]);
  const recordId = (await db.get<{ id: string }>("select id from catalog_records where source_id = 'hr'"))!.id;
  const request = { workspaceId: "ws", userId: "u1", recordId, reason: "payroll audit" };
  await assert.rejects(async () => revealMaskedRecord(db, { ...request, role: "analyst" }), (error: { status?: number }) => error.status === 403);
  await assert.rejects(async () => revealMaskedRecord(db, { ...request, role: "admin", reason: "x" }), (error: { status?: number }) => error.status === 400);
  assert.match((await revealMaskedRecord(db, { ...request, role: "admin" })).content, /90000/);
  const audit = (await db.get<{ details: string }>("select action, details from audit_events where action = 'Masked values revealed'"))!;
  assert.match(audit.details, /payroll audit/);
});

test("catalog lists fields with masked and sensitive hints, scoped to readable sources", async () => {
  const db = await createIndexDb();
  await addSource(db, "people");
  await addSource(db, "board");
  await db.run("update sources set masked_columns = '[\"salary\"]' where id = 'people'");
  await db.run("update sources set access_role = 'owner' where id = 'board'");
  await ingest(db, "people", [{ ...doc("p1", "row"), fields: ["name", "email", "salary"], domain: "structured" }]);
  const catalog = await buildCatalog(db, "ws", "analyst");
  assert.deepEqual(catalog.map((source) => source.id), ["people"]);
  const fields = Object.fromEntries(catalog[0].fields.map((field) => [field.name, field]));
  assert.equal(fields.salary.masked, true);
  assert.equal(fields.email.sensitive, true);
  assert.equal(fields.name.sensitive, false);
});

test("S3 lake starts uploads on put and surfaces failures on flush", async () => {
  const sent: string[] = [];
  const lake = new S3LakeStorage("bucket", "vm/", { async send(command: unknown) {
    const key = (command as { input: { Key: string } }).input.Key;
    sent.push(key);
    if (key.endsWith("bad.json")) throw new Error("denied");
    return {};
  } });
  assert.equal(lake.put("curated/s1/a.json", "{}"), "s3://bucket/vm/curated/s1/a.json");
  await lake.flush();
  lake.put("curated/s1/bad.json", "{}");
  await assert.rejects(lake.flush(), /1 lake upload\(s\) failed/);
  await lake.flush();
  assert.deepEqual(sent, ["vm/curated/s1/a.json", "vm/curated/s1/bad.json"]);
  assert.throws(() => lake.put("../escape", "{}"));
});
