import test from "node:test";
import assert from "node:assert/strict";
import { summarize } from "../src/lib/version-info.ts";

const commit = "63643a79433409db356235630c7c815941170971";
const compare = (status: string, ahead: number, behind: number) => ({
  status, ahead_by: ahead, behind_by: behind,
  files: [{ filename: "src/app/page.tsx", status: "modified" }],
  base_commit: { commit: { committer: { date: "2026-12-31T13:30:00Z" } } },
});

test("version summary: tagged installation equal to the latest release is up to date", () => {
  const result = summarize(commit, "v1.12.31-3", "v1.12.31-3", compare("identical", 0, 0));
  assert.equal(result.installed.label, "v1.12.31-3");
  assert.equal(result.installed.committedAt, "2026-12-31T13:30:00Z");
  assert.deepEqual(result.update, { state: "up-to-date", aheadBy: 0, behindBy: 0, files: [] });
});

test("version summary: older installation reports the update and its changed files", () => {
  const result = summarize(commit, null, "v1.12.32", compare("ahead", 2, 0));
  assert.equal(result.installed.label, "63643a7");
  assert.equal(result.update.state, "available");
  assert.equal(result.update.aheadBy, 2);
  assert.deepEqual(result.update.files, [{ name: "src/app/page.tsx", status: "modified" }]);
});

test("version summary: untagged build after the latest release gets a describe-style label", () => {
  const result = summarize(commit, null, "v1.12.31-3", compare("behind", 0, 4));
  assert.equal(result.installed.label, "v1.12.31-3-4-g63643a7");
  assert.equal(result.update.state, "newer");
  assert.deepEqual(result.update.files, []);
});

test("version summary: unknown when GitHub could not compare", () => {
  const result = summarize(null, null, null, null);
  assert.equal(result.installed.label, "unknown build");
  assert.equal(result.update.state, "unknown");
});
