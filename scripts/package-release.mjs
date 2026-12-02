import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { packageRelease } from "../src/lib/updater-core.ts";

const root = process.cwd();
if (execFileSync("git", ["status", "--porcelain"], { encoding: "utf8" }).trim()) {
  throw new Error("Publish releases only from a clean checkout, including untracked files.");
}
const commit = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const names = execFileSync("git", ["ls-files", "-z"], { encoding: "utf8" }).split("\0").filter(Boolean);
const { RELEASE_VERSION: version, RELEASE_COMPATIBLE_FROM: from, RELEASE_COMPATIBILITY_STATEMENT: statement,
  RELEASE_SIGNING_KEY_FILE: keyFile, RELEASE_OUTPUT: output } = process.env;
if (!version || !from || !statement || !keyFile || !output || process.env.RELEASE_DATA_COMPATIBLE !== "true" ||
  process.env.RELEASE_ROLLBACK_SAFE !== "true") {
  throw new Error("Explicit version, output, signing key and publisher compatibility approval are required.");
}
const text = await packageRelease(root, names, {
  protocol: 1, product: "vynmesh", version, commit,
  publishedAt: new Date().toISOString(),
  compatibility: { from: from.split(",").map((value) => value.trim()), dataCompatible: true, rollbackSafe: true, statement },
}, await readFile(keyFile, "utf8"));
await writeFile(output, text, { flag: "wx", mode: 0o600 });
console.log("Signed release package created.");
