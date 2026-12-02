import { readFile, lstat } from "node:fs/promises";
import path from "node:path";
import { atomicJson, compareRelease, installed, loadConfig, lockState, readPackage, verifyHealth } from "../src/lib/updater-core.ts";

const config = await loadConfig();
if (!config || config.enabled) throw new Error("Baseline provisioning requires a configured, disabled updater.");
const filename = process.argv[2];
if (!filename || process.argv[3] !== "--trust-installed-release") {
  throw new Error("Provide the installed signed package and --trust-installed-release after independently confirming its signing key.");
}
const unlock = await lockState(config);
try {
  const baselineFile = path.join(config.stateDir, "baseline.json");
  try {
    await lstat(baselineFile);
    throw new Error("A baseline already exists. Do not overwrite it.");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const { envelope, manifest } = readPackage(await readFile(filename, "utf8"), config.publicKey);
  const report = await compareRelease(config.root, manifest, manifest);
  if (report.conflicts.length) throw new Error(`Installed files do not match the signed release: ${report.conflicts.join(", ")}`);
  await verifyHealth(config, manifest.commit);
  await atomicJson(baselineFile, { manifest: envelope.manifest, signature: envelope.signature });
  await installed(config);
  console.log("Trusted installed baseline provisioned. Installation remains disabled.");
} finally { await unlock(); }
