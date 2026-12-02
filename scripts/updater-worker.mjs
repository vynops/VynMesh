import { getJob, installApproved, loadConfig } from "../src/lib/updater-core.ts";

const config = await loadConfig();
if (!config) throw new Error("VYNMESH_UPDATER_CONFIG is required.");
let exiting = false;
process.on("SIGTERM", () => { exiting = true; });
process.on("SIGINT", () => { exiting = true; });
while (!exiting) {
  try {
    const phase = (await getJob(config))?.phase;
    if (phase && !["approved", "verified", "failed", "installed", "rolled_back"].includes(phase)) {
      throw new Error("Interrupted installation or manual recovery state. Inspect the retained lock and backups before restarting the worker.");
    }
    if (phase === "approved") await installApproved(config);
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Updater worker failed.");
    process.exitCode = 1;
    break;
  }
  if (process.argv.includes("--once")) break;
  await new Promise((resolve) => setTimeout(resolve, 3000));
}
