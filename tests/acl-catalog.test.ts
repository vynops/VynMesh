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

test("record ACLs hide items from users who are not listed, but not from admins", () => {
  const db = createIndexDb();
  addSource(db, "docs");
  ingest(db, "docs", [{ ...doc("secret.txt", "Merger plan for project falcon"), allowedPrincipals: ["Alice@Example.com"] }, doc("open.txt", "Public note about project falcon")]);
  const search = (role: string, email?: string) => hybridSearch(db, { workspaceId: "ws", question: "project falcon", filters: { principals: recordPrincipals(role, email) } }).map((chunk) => chunk.title).sort();
  assert.deepEqual(search("viewer", "bob@example.com"), ["open.txt"]);
  assert.deepEqual(search("viewer", "alice@example.com"), ["open.txt", "secret.txt"]);
  assert.deepEqual(search("admin"), ["open.txt", "secret.txt"]);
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

test("revealing masked values needs the unmask role and a reason, and is audited", () => {
  const db = createIndexDb();
  addSource(db, "hr");
  ingest(db, "hr", [doc("emp-1", "name: Ann. salary: [masked]")]);
  db.prepare("update sources set unmask_role = 'admin' where id = 'hr'").run();
  db.prepare("update catalog_records set masked_original = ? where source_id = 'hr'").run(encryptConfig({ title: "emp-1", content: "name: Ann. salary: 90000" }));
  const recordId = (db.prepare("select id from catalog_records where source_id = 'hr'").get() as { id: string }).id;
  const request = { workspaceId: "ws", userId: "u1", recordId, reason: "payroll audit" };
  assert.throws(() => revealMaskedRecord(db, { ...request, role: "analyst" }), (error: { status?: number }) => error.status === 403);
  assert.throws(() => revealMaskedRecord(db, { ...request, role: "admin", reason: "x" }), (error: { status?: number }) => error.status === 400);
  assert.match(revealMaskedRecord(db, { ...request, role: "admin" }).content, /90000/);
  const audit = db.prepare("select action, details from audit_events where action = 'Masked values revealed'").get() as { details: string };
  assert.match(audit.details, /payroll audit/);
});

test("catalog lists fields with masked and sensitive hints, scoped to readable sources", () => {
  const db = createIndexDb();
  addSource(db, "people");
  addSource(db, "board");
  db.prepare("update sources set masked_columns = '[\"salary\"]' where id = 'people'").run();
  db.prepare("update sources set access_role = 'owner' where id = 'board'").run();
  ingest(db, "people", [{ ...doc("p1", "row"), fields: ["name", "email", "salary"], domain: "structured" }]);
  const catalog = buildCatalog(db, "ws", "analyst");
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
