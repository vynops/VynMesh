import assert from "node:assert/strict";
import test from "node:test";
import { execDdl } from "../src/lib/sql/dialect.ts";
import { createTestDb } from "./helpers/test-db.ts";
import { AI_USAGE_SCHEMA, getAiUsageSummary, readProviderUsage, requestAiWithUsage } from "../src/lib/ai-usage.ts";

async function createDatabase() {
  const database = await createTestDb();
  await database.exec("create table workspaces (id text primary key); insert into workspaces values ('a'), ('b');");
  await execDdl(database, AI_USAGE_SCHEMA);
  return database;
}

test("provider token counts handle caching, partial reports and invalid values", () => {
  assert.deepEqual(readProviderUsage("anthropic", { usage: { input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 3, cache_read_input_tokens: 4 } }),
    { promptTokens: 17, completionTokens: 5, totalTokens: 22 });
  assert.deepEqual(readProviderUsage("openai", { usage: { prompt_tokens: 4, completion_tokens: 6 } }),
    { promptTokens: 4, completionTokens: 6, totalTokens: 10 });
  assert.deepEqual(readProviderUsage("custom", { usage: { prompt_tokens: -1, completion_tokens: 1.5, total_tokens: 0 } }),
    { promptTokens: null, completionTokens: null, totalTokens: 0 });
  assert.deepEqual(readProviderUsage("anthropic", { usage: { input_tokens: 10, output_tokens: 2, cache_read_input_tokens: "unknown" } }),
    { promptTokens: null, completionTokens: 2, totalTokens: null });
  assert.deepEqual(readProviderUsage("openai", { usage: { prompt_tokens: Number.MAX_SAFE_INTEGER, completion_tokens: 1 } }),
    { promptTokens: Number.MAX_SAFE_INTEGER, completionTokens: 1, totalTokens: null });
});

test("provider attempts persist reported usage and retain unknowns on errors", async (context) => {
  const database = await createDatabase();
  context.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    const url = new URL(String(input));
    assert.ok((await database.get<{ count: number }>("select count(*) as count from ai_usage_events"))!.count > 0);
    if (url.pathname === "/network-error") throw new Error("fixture network error");
    if (url.pathname === "/http-error") return new Response(null, { status: 429 });
    if (url.pathname === "/invalid-json") return new Response("{");
    const bodies: Record<string, unknown> = {
      "/openai": { usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 } },
      "/anthropic": { usage: { input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 3, cache_read_input_tokens: 4 } },
      "/partial": { usage: { total_tokens: 9 } },
      "/missing": { choices: [] },
    };
    return Response.json(bodies[url.pathname]);
  });
  const call = (name: string, provider = "openai") => requestAiWithUsage(database, {
    workspaceId: "a", provider, model: "fixture-model", endpoint: `https://fixture.invalid/${name}`,
    init: { method: "POST", headers: { Authorization: "fixture-secret" }, body: "fixture-prompt" },
  });
  try {
    assert.equal((await call("openai")).usage?.totalTokens, 18);
    assert.equal((await call("anthropic", "anthropic")).usage?.totalTokens, 22);
    assert.equal((await call("partial")).usage?.totalTokens, 9);
    assert.equal((await call("missing")).usage?.totalTokens, null);
    assert.equal((await call("http-error")).response.status, 429);
    await assert.rejects(call("network-error"), /fixture network error/);
    await assert.rejects(call("invalid-json"), SyntaxError);
    assert.deepEqual((await getAiUsageSummary(database, "a")).allTime, {
      requests: 7, promptTokens: 28, promptReported: 2, completionTokens: 12, completionReported: 2, totalTokens: 49, totalReported: 3,
    });
    const saved = JSON.stringify(await database.all("select * from ai_usage_events"));
    assert.doesNotMatch(saved, /fixture-secret|fixture-prompt|fixture\.invalid/);
  } finally { await database.close(); }
});

test("summaries use UTC day boundaries and isolate workspaces", async () => {
  const database = await createDatabase();
  const insert = `insert into ai_usage_events
    (workspace_id, provider, model, prompt_tokens, completion_tokens, total_tokens, created_at) values (?, ?, ?, ?, ?, ?, ?)`;
  try {
    await database.run(insert, ["a", "openai", "model-a", 10, 5, 15, "2026-03-08T00:00:00.000Z"]);
    await database.run(insert, ["a", "openai", "model-a", null, null, null, "2026-03-08T12:00:00.000Z"]);
    await database.run(insert, ["a", "anthropic", "model-b", 20, 3, 23, "2026-03-02T00:00:00.000Z"]);
    await database.run(insert, ["a", "groq", "old-model", 30, 4, 34, "2026-03-01T23:59:59.999Z"]);
    await database.run(insert, ["a", "custom", "future-model", 40, 5, 45, "2026-03-09T00:00:00.000Z"]);
    await database.run(insert, ["b", "openai", "private-model", 999, 1, 1000, "2026-03-08T00:00:00.000Z"]);
    const usage = await getAiUsageSummary(database, "a", new Date("2026-03-08T23:59:30.000Z"));
    assert.deepEqual(usage.today, {
      requests: 2, promptTokens: 10, promptReported: 1, completionTokens: 5, completionReported: 1, totalTokens: 15, totalReported: 1,
    });
    assert.deepEqual(usage.allTime, {
      requests: 5, promptTokens: 100, promptReported: 4, completionTokens: 17, completionReported: 4, totalTokens: 117, totalReported: 4,
    });
    assert.deepEqual(usage.last7DaysByModel, [
      { date: "2026-03-08", provider: "openai", model: "model-a", requests: 2, totalTokens: 15, totalReported: 1 },
      { date: "2026-03-02", provider: "anthropic", model: "model-b", requests: 1, totalTokens: 23, totalReported: 1 },
    ]);
    assert.equal((await getAiUsageSummary(database, "b", new Date("2026-03-08T23:59:30.000Z"))).today.totalTokens, 1000);
  } finally { await database.close(); }
});
