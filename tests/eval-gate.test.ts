/**
 * Release gate (C-11): computes answer-quality metrics on the fixture set and fails if any falls below
 * tests/fixtures/eval-thresholds.json. Set EVAL_REPORT=path.json to also write the metrics for CI artifacts.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { assessEvidence } from "../src/lib/answering.ts";
import { embedPendingChunks } from "../src/lib/embeddings.ts";
import { hybridSearch } from "../src/lib/retrieval.ts";
import { guardSql } from "../src/lib/sql-guard.ts";
import { isAnalyticalQuestion } from "../src/lib/text-to-sql.ts";
import { addSource, createIndexDb, doc, fakeEmbed, fakeEmbedder, ingest } from "./helpers/index-db.ts";

type Question = { question: string; expected: string };
type EvalSet = { documents: Array<{ source: string; locator: string; title: string; content: string }>; questions: Question[]; semanticQuestions: Question[]; unanswerable: string[] };
type Thresholds = { retrievalRecallAt3: number; hybridRecallAt3: number; semanticRecallAt3: number; declineAccuracy: number; sqlGuardAccuracy: number; routingAccuracy: number; sqlGuardCases: Array<{ sql: string; allowed: boolean }>; routingCases: Array<{ question: string; analytical: boolean }> };

const read = <T>(name: string) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8")) as T;
const evalSet = read<EvalSet>("eval-set.json");
const thresholds = read<Thresholds>("eval-thresholds.json");
const MODEL = "fake-embed";

test("release gate: answer quality meets the configured thresholds", async () => {
  const db = await createIndexDb();
  for (const source of new Set(evalSet.documents.map((item) => item.source))) {
    await addSource(db, source);
    await ingest(db, source, evalSet.documents.filter((item) => item.source === source).map((item) => doc(item.locator, item.content, item.title)));
  }
  await embedPendingChunks(db, "ws", MODEL, fakeEmbedder);
  const search = (question: string, semantic: boolean) => hybridSearch(db, { workspaceId: "ws", question, limit: 3, perRecord: 1, ...(semantic ? { queryVector: fakeEmbed(question), embeddingModel: MODEL } : {}) });
  const ratio = async <T>(items: T[], pass: (item: T) => boolean | Promise<boolean>) => { let passed = 0; for (const item of items) if (await pass(item)) passed++; return passed / items.length; };
  const recall = (questions: Question[], semantic: boolean) => ratio(questions, async (item) => (await search(item.question, semantic)).some((chunk) => chunk.location === item.expected));

  const metrics = {
    retrievalRecallAt3: await recall(evalSet.questions, false),
    hybridRecallAt3: await recall(evalSet.questions, true),
    semanticRecallAt3: await recall(evalSet.semanticQuestions, true),
    declineAccuracy: await ratio(evalSet.unanswerable.flatMap((question) => [false, true].map((semantic) => ({ question, semantic }))), async ({ question, semantic }) => !assessEvidence(question, await search(question, semantic)).sufficient),
    sqlGuardAccuracy: await ratio(thresholds.sqlGuardCases, (item) => guardSql(item.sql).ok === item.allowed),
    routingAccuracy: await ratio(thresholds.routingCases, (item) => isAnalyticalQuestion(item.question) === item.analytical),
  };
  if (process.env.EVAL_REPORT) writeFileSync(process.env.EVAL_REPORT, JSON.stringify({ generatedAt: new Date().toISOString(), metrics, thresholds: Object.fromEntries(Object.keys(metrics).map((key) => [key, thresholds[key as keyof typeof metrics]])) }, null, 2));
  const failures = Object.entries(metrics).filter(([key, value]) => value < thresholds[key as keyof typeof metrics]).map(([key, value]) => `${key} ${value.toFixed(2)} < ${thresholds[key as keyof typeof metrics]}`);
  assert.deepEqual(failures, [], `Release gate failed: ${failures.join("; ")}`);
});
