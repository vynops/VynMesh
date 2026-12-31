import test from "node:test";
import assert from "node:assert/strict";
import { ConnectorError, httpError, limitedQuery } from "../src/lib/connector-limits.ts";
import { readPostgresSource, rowLocator } from "../src/lib/connectors.ts";
import { readMicrosoftSource, readRestSource, readS3Source } from "../src/lib/connector-adapters.ts";

const json = (body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json", ...headers } });

test("limitedQuery wraps SELECT/WITH and rejects writes and multiple statements", () => {
  assert.equal(limitedQuery("select * from orders;", 10), "select * from (select * from orders) as vynmesh_source limit 11");
  assert.match(limitedQuery("WITH x AS (select 1) select * from x", 5), /limit 6$/);
  assert.throws(() => limitedQuery("delete from orders"), /Only SELECT/);
  assert.throws(() => limitedQuery("select 1; drop table orders"), /single SELECT/);
  assert.throws(() => limitedQuery("  "), /required/);
});

test("httpError marks auth failures as non-retryable and 5xx as retryable", () => {
  assert.equal(httpError("REST", 401).retryable, false);
  assert.equal(httpError("REST", 404).retryable, false);
  assert.equal(httpError("REST", 429).retryable, true);
  assert.equal(httpError("REST", 503).retryable, true);
});

function fakePg(rows: Record<string, unknown>[], fail?: { code: string }) {
  const queries: Array<{ text: string; values?: unknown[] }> = [];
  let ended = false;
  return {
    queries, get ended() { return ended; },
    factory: () => ({
      connect: async () => undefined,
      query: async (text: string, values?: unknown[]) => { queries.push({ text, values }); if (fail && text.startsWith("select")) throw Object.assign(new Error("boom"), fail); return { rows: text.startsWith("select") ? rows : [] }; },
      end: async () => { ended = true; },
    }),
  };
}

test("postgres reads inside a read-only transaction with timeout and stable key locators", async () => {
  const pg = fakePg([{ id: 7, customer: "Acme" }, { id: 9, customer: "Beta" }]);
  const result = await readPostgresSource("postgres://x", "select * from orders", { keyColumn: "id", clientFactory: pg.factory });
  assert.equal(pg.queries[0].text, "begin read only");
  assert.match(pg.queries[1].text, /^set local statement_timeout = \d+$/);
  assert.match(pg.queries[2].text, /^select \* from \(select \* from orders\) as vynmesh_source limit \d+$/);
  assert.equal(pg.queries[3].text, "commit");
  assert.deepEqual(result.records.map((record) => record.sourceLocator), ["key/7", "key/9"]);
  assert.equal(result.complete, true);
  assert.ok(pg.ended);
});

test("postgres incremental reads use the cursor column and return the new cursor", async () => {
  const pg = fakePg([{ id: 3, updated_at: "2026-01-02" }, { id: 4, updated_at: "2026-01-03" }]);
  const result = await readPostgresSource("postgres://x", "select * from orders", { keyColumn: "id", cursorColumn: "updated_at", lastCursor: "2026-01-01", clientFactory: pg.factory });
  const select = pg.queries.find((query) => query.text.startsWith("select"))!;
  assert.match(select.text, /where "updated_at" > \$1 order by "updated_at" limit \d+$/);
  assert.deepEqual(select.values, ["2026-01-01"]);
  assert.equal(result.cursor, "2026-01-03");
  assert.equal(result.complete, false, "incremental reads must not soft-delete unseen rows");
  await assert.rejects(readPostgresSource("postgres://x", "select 1", { cursorColumn: "x; drop", clientFactory: pg.factory }), /Invalid cursor column/);
});

test("postgres errors become friendly, non-retryable connector errors and roll back", async () => {
  const pg = fakePg([], { code: "25006" });
  await assert.rejects(readPostgresSource("postgres://x", "select 1", { clientFactory: pg.factory }), (error: unknown) => error instanceof ConnectorError && !error.retryable && /read-only/.test(error.message));
  assert.ok(pg.queries.some((query) => query.text === "rollback"));
});

test("rowLocator falls back to row position without a key", () => {
  assert.equal(rowLocator({ a: 1 }, 0), "row/1");
  assert.equal(rowLocator({ id: null }, 4, "id"), "row/5");
});

test("REST source follows nextUrlPath and Link header pagination", async (context) => {
  const calls: string[] = [];
  context.mock.method(globalThis, "fetch", async (url: string) => {
    calls.push(url);
    if (url === "https://api.test/items") return json({ data: [{ id: 1, name: "a" }], next: "/items?page=2" });
    if (url === "https://api.test/items?page=2") return json({ data: [{ id: 2, name: "b" }], next: null });
    throw new Error(`unexpected ${url}`);
  });
  const records = await readRestSource({ url: "https://api.test/items", itemsPath: "data", nextUrlPath: "next" });
  assert.equal(records.length, 2);
  assert.deepEqual(calls, ["https://api.test/items", "https://api.test/items?page=2"]);

  context.mock.method(globalThis, "fetch", async (url: string) => url.endsWith("/v?p=2") ? json([{ id: 3 }]) : json([{ id: 1 }, { id: 2 }], { Link: '<https://api.test/v?p=2>; rel="next"' }));
  assert.equal((await readRestSource({ url: "https://api.test/v" })).length, 3);
});

test("REST source reports missing itemsPath, auth failures and timeouts clearly", async (context) => {
  context.mock.method(globalThis, "fetch", async () => json({ other: [] }));
  await assert.rejects(readRestSource({ url: "https://api.test/x", itemsPath: "data" }), /no value at "data"/);
  context.mock.method(globalThis, "fetch", async () => new Response("", { status: 401 }));
  await assert.rejects(readRestSource({ url: "https://api.test/x" }), (error: unknown) => error instanceof ConnectorError && !error.retryable);
  context.mock.method(globalThis, "fetch", async () => { throw Object.assign(new Error("timed out"), { name: "TimeoutError" }); });
  await assert.rejects(readRestSource({ url: "https://api.test/x" }), /timed out/);
});

test("Microsoft Graph source walks folders, follows nextLink and parses downloads", async (context) => {
  const drive = "https://graph.microsoft.com/v1.0/drives/d1";
  const calls: string[] = [];
  context.mock.method(globalThis, "fetch", async (url: string) => {
    calls.push(url);
    if (url === `${drive}/items/f0/children`) return json({ value: [{ id: "sub", name: "Policies", folder: {} }], "@odata.nextLink": `${drive}/items/f0/children?page=2` });
    if (url === `${drive}/items/f0/children?page=2`) return json({ value: [{ id: "a", name: "notes.txt", file: {}, size: 10, "@microsoft.graph.downloadUrl": "https://dl.test/a" }, { id: "b", name: "image.png", file: {}, "@microsoft.graph.downloadUrl": "https://dl.test/b" }] });
    if (url === `${drive}/items/sub/children`) return json({ value: [{ id: "c", name: "travel.md", file: {}, "@microsoft.graph.downloadUrl": "https://dl.test/c" }] });
    if (url === "https://dl.test/a") return new Response("Quarterly notes");
    if (url === "https://dl.test/c") return new Response("Travel policy text");
    throw new Error(`unexpected ${url}`);
  });
  const records = await readMicrosoftSource({ accessToken: "t", driveId: "d1", folderId: "f0" }, "onedrive");
  assert.deepEqual(records.map((record) => record.sourceLocator).sort(), ["Policies/travel.md", "notes.txt"]);
  assert.ok(!calls.includes("https://dl.test/b"), "unsupported files are not downloaded");
});

test("S3 source paginates with continuation tokens and skips unsupported or oversized objects", async () => {
  const sent: Array<{ name: string; input: Record<string, unknown> }> = [];
  const client = {
    send: async (command: { constructor: { name: string }; input: Record<string, unknown> }) => {
      sent.push({ name: command.constructor.name, input: command.input });
      if (command.constructor.name === "ListObjectsV2Command") {
        return command.input.ContinuationToken
          ? { Contents: [{ Key: "docs/b.csv", Size: 20 }], IsTruncated: false }
          : { Contents: [{ Key: "docs/a.txt", Size: 5 }, { Key: "docs/big.txt", Size: 999_999_999 }, { Key: "docs/x.bin", Size: 5 }, { Key: "docs/" }], IsTruncated: true, NextContinuationToken: "t2" };
      }
      const body = command.input.Key === "docs/a.txt" ? "hello" : "id,name\n1,Acme\n2,Beta";
      return { Body: { transformToByteArray: async () => new TextEncoder().encode(body) } };
    },
  };
  const records = await readS3Source({ bucket: "b", prefix: "docs/" }, client);
  assert.equal(records.length, 3);
  assert.ok(records.some((record) => record.sourceLocator === "docs/a.txt"));
  assert.equal(sent.filter((item) => item.name === "GetObjectCommand").length, 2);
  assert.equal(new Set(records.map((record) => record.sourceLocator)).size, 3, "locators are unique across objects");
});
