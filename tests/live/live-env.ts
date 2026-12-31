/**
 * Live tests talk to real services. They skip when their environment variables are missing, unless the group is listed in
 * VYNMESH_LIVE_REQUIRE (comma separated, e.g. "postgres,s3"), in which case missing configuration fails the run so CI
 * can never pass by silently skipping.
 */
export function liveEnv<const K extends string>(group: string, required: readonly K[], optional: readonly string[] = []) {
  const missing = required.filter((name) => !process.env[name]);
  const mustRun = (process.env.VYNMESH_LIVE_REQUIRE ?? "").split(",").map((item) => item.trim()).includes(group);
  if (missing.length > 0 && mustRun) throw new Error(`Live test group "${group}" is required but ${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} not set.`);
  const values = Object.fromEntries([...required, ...optional].map((name) => [name, process.env[name] ?? ""])) as Record<K, string> & Record<string, string>;
  return { skip: missing.length > 0 ? `set ${missing.join(", ")} to run the ${group} live tests` : false as const, env: values };
}

export const runId = `vm-live-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
