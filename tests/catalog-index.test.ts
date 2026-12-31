import test from "node:test";
import assert from "node:assert/strict";
import { backfillChunks } from "../src/lib/catalog-writer.ts";
import { chunkText } from "../src/lib/chunking.ts";
import { decodeVector, embeddingEndpoint, embeddingsEnabled, embedPendingChunks, encodeVector, normalize } from "../src/lib/embeddings.ts";
import { claimNextJob, completeJob, enqueueDueSchedules, enqueueJob, failJob, latestJobsBySource, MAX_JOB_ATTEMPTS, recoverInterruptedJobs } from "../src/lib/sync-jobs.ts";
import { addSource, createIndexDb, doc, fakeEmbedder, ingest } from "./helpers/index-db.ts";

test("chunkText keeps short text whole and splits long text on boundaries with overlap", () => {
  assert.deepEqual(chunkText("  "), []);
  assert.equal(chunkText("Short note.").length, 1);
  const sentences = Array.from({ length: 60 }, (_, index) => `Sentence number ${index} talks about topic ${index}.`).join(" ");
  const chunks = chunkText(sentences, 400, 80);
  assert.ok(chunks.length > 3);
  for (const chunk of chunks) assert.ok(chunk.text.length <= 400);
  assert.ok(chunks.slice(1).every((chunk, index) => chunk.start < chunks[index].end), "chunks overlap");
  assert.ok(chunks.slice(0, -1).every((chunk) => /[.]$/.test(chunk.text)), "prefers sentence boundaries");
});

test("applyRecords skips unchanged records, updates changed ones and soft-deletes missing ones", async () => {
  const db = await createIndexDb();
  await addSource(db, "s1");
  const first = await ingest(db, "s1", [doc("a", "Alpha policy text"), doc("b", "Beta policy text")]);
  assert.deepEqual({ added: first.added, updated: first.updated, unchanged: first.unchanged }, { added: 2, updated: 0, unchanged: 0 });
  assert.equal(first.chunksWritten, 2);

  const second = await ingest(db, "s1", [doc("a", "Alpha policy text"), doc("b", "Beta policy text, revised")]);
  assert.deepEqual({ added: second.added, updated: second.updated, unchanged: second.unchanged, removed: second.removed }, { added: 0, updated: 1, unchanged: 1, removed: 0 });

  const third = await ingest(db, "s1", [doc("a", "Alpha policy text")]);
  assert.equal(third.removed, 1);
  const removed = (await db.get<{ removed_at: string | null }>("select removed_at from catalog_records where title = 'b'"))!;
  assert.ok(removed.removed_at);
  assert.equal((await db.get<{ n: number }>("select count(*) as n from record_chunks"))!.n, 1, "chunks of removed records are dropped");
  assert.equal((await db.get<{ n: number }>("select count(*) as n from chunk_fts where record_id in (select id from catalog_records where title = 'b')"))!.n, 0);

  const partial = await ingest(db, "s1", [doc("c", "Gamma")], false);
  assert.equal(partial.removed, 0, "incomplete reads never delete");

  const restored = await ingest(db, "s1", [doc("a", "Alpha policy text"), doc("b", "Beta policy text, revised"), doc("c", "Gamma")]);
  assert.equal(restored.updated, 1, "a removed record that reappears is restored");
  assert.equal((await db.get<{ n: number }>("select count(*) as n from catalog_records where removed_at is null"))!.n, 3);
});

test("chunks index redacted text, not raw PII", async () => {
  const db = await createIndexDb();
  await addSource(db, "s1");
  await ingest(db, "s1", [doc("p", "Escalate to jane.doe@example.com today")]);
  const chunk = (await db.get<{ text: string }>("select text from record_chunks"))!;
  assert.ok(!chunk.text.includes("jane.doe@example.com"));
});

test("backfillChunks indexes records created before the chunk table existed", async () => {
  const db = await createIndexDb();
  await addSource(db, "s1");
  await ingest(db, "s1", [doc("a", "Legacy content")]);
  await db.exec("delete from chunk_fts; delete from record_chunks;");
  assert.deepEqual(await backfillChunks(db), { records: 1, chunks: 1 });
  assert.deepEqual(await backfillChunks(db), { records: 0, chunks: 0 });
});

test("job queue dedupes active jobs, runs sync before embed, retries then fails", async () => {
  const db = await createIndexDb();
  const embed = await enqueueJob(db, { workspaceId: "ws", kind: "embed" });
  const sync = await enqueueJob(db, { workspaceId: "ws", sourceId: "s1", kind: "sync" });
  assert.equal((await enqueueJob(db, { workspaceId: "ws", sourceId: "s1", kind: "sync" })).deduplicated, true);
  const claimed = (await claimNextJob(db))!;
  assert.equal(claimed.id, sync.id);
  assert.equal(claimed.attempts, 1);

  let job = claimed;
  for (let attempt = 1; attempt < MAX_JOB_ATTEMPTS; attempt++) {
    assert.equal(await failJob(db, job, "network", true), true);
    job = (await claimNextJob(db))!;
    assert.equal(job.id, sync.id);
  }
  assert.equal(await failJob(db, job, "network", true), false);
  assert.equal((await latestJobsBySource(db, "ws")).get("s1")?.status, "failed");

  const next = (await claimNextJob(db))!;
  assert.equal(next.id, embed.id);
  await completeJob(db, next.id, { embedded: 1 });
  assert.equal(await claimNextJob(db), undefined);

  const nonRetryable = await enqueueJob(db, { workspaceId: "ws", sourceId: "s2", kind: "sync" });
  assert.equal(await failJob(db, (await claimNextJob(db))!, "bad credentials", false), false);
  assert.equal((await db.get<{ status: string }>("select status from sync_jobs where id = ?", [nonRetryable.id]))!.status, "failed");
});

test("interrupted running jobs are re-queued on startup", async () => {
  const db = await createIndexDb();
  await enqueueJob(db, { workspaceId: "ws", sourceId: "s1", kind: "sync" });
  await claimNextJob(db);
  assert.equal(await recoverInterruptedJobs(db), 1);
  assert.equal((await claimNextJob(db))?.source_id, "s1");
});

test("schedules enqueue only sources whose interval elapsed", async () => {
  const db = await createIndexDb();
  await addSource(db, "due", "due", { syncIntervalMinutes: 60, lastSync: "2026-01-01 00:00:00" });
  await addSource(db, "fresh", "fresh", { syncIntervalMinutes: 60, lastSync: "2026-01-01 00:50:00" });
  await addSource(db, "manual", "manual", { syncIntervalMinutes: 0 });
  await addSource(db, "gone", "gone", { syncIntervalMinutes: 15 });
  await db.run("update sources set deleted_at = datetime('now') where id = 'gone'");
  assert.equal(await enqueueDueSchedules(db, new Date("2026-01-01T01:10:00Z")), 1);
  assert.equal((await claimNextJob(db))?.source_id, "due");
  assert.equal(await enqueueDueSchedules(db, new Date("2026-01-01T01:10:00Z")), 0, "a fresh attempt postpones the next run");
});

test("embedding endpoint derivation and vector encoding", () => {
  assert.equal(embeddingEndpoint("openai-compatible", "https://api.x/v1/chat/completions"), "https://api.x/v1/embeddings");
  assert.equal(embeddingEndpoint("openai-compatible", "https://api.x/v1/"), "https://api.x/v1/embeddings");
  assert.equal(embeddingEndpoint("anthropic", "https://api.anthropic.com/v1/messages"), "");
  assert.equal(embeddingsEnabled({ provider: "p", endpoint: "e", apiKey: "", model: "m" }), false);
  const vector = normalize(Float32Array.from([3, 4]));
  assert.deepEqual([...decodeVector(encodeVector(vector))].map((value) => Number(value.toFixed(2))), [0.6, 0.8]);
});

test("embedPendingChunks embeds missing vectors and re-embeds when the model changes", async () => {
  const db = await createIndexDb();
  await addSource(db, "s1");
  await ingest(db, "s1", [doc("a", "Alpha"), doc("b", "Beta"), doc("c", "Gamma")]);
  assert.deepEqual(await embedPendingChunks(db, "ws", "m1", fakeEmbedder, 2), { embedded: 2, remaining: 1 });
  assert.deepEqual(await embedPendingChunks(db, "ws", "m1", fakeEmbedder), { embedded: 1, remaining: 0 });
  assert.deepEqual(await embedPendingChunks(db, "ws", "m2", fakeEmbedder), { embedded: 3, remaining: 0 });
  await ingest(db, "s1", [doc("a", "Alpha"), doc("b", "Beta"), doc("c", "Gamma")]);
  assert.equal((await db.get<{ n: number }>("select count(*) as n from record_chunks where embedding is null"))!.n, 0, "unchanged re-syncs keep embeddings");
});
