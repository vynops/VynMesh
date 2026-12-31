#!/usr/bin/env node
// End-to-end smoke test against a running VynMesh (container, Kubernetes, or server).
// Usage: node scripts/smoke-test.mjs --base http://127.0.0.1:3090 --commit <sha> --password <new owner password> [--first-run] [--timeout 300]
// --first-run signs in with the seeded owner (owner@vynmesh.local / changeme) and sets --password; without it, signs in with --password.
import { parseArgs } from "node:util";

const { values: args } = parseArgs({ options: { base: { type: "string" }, commit: { type: "string" }, password: { type: "string" }, "first-run": { type: "boolean", default: false }, timeout: { type: "string", default: "300" } } });
if (!args.base || !args.password) { console.error("--base and --password are required"); process.exit(2); }
const base = args.base.replace(/\/+$/, "");
const OWNER = "owner@vynmesh.local";

let failures = 0;
function check(name, ok, detail = "") {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? ` - ${detail}` : ""}`);
  if (!ok) failures++;
  return ok;
}
function cookieFrom(response, name) {
  const header = response.headers.getSetCookie().find((value) => value.startsWith(`${name}=`));
  return header ? header.split(";")[0] : undefined;
}
async function request(path, init = {}) {
  const response = await fetch(`${base}${path}`, { ...init, headers: { "Content-Type": "application/json", ...init.headers }, redirect: "manual" });
  const text = await response.text();
  let body; try { body = JSON.parse(text); } catch { body = text; }
  return { response, status: response.status, body };
}

// 1. Health (waits for startup).
const deadline = Date.now() + Number(args.timeout) * 1000;
let health;
while (Date.now() < deadline) {
  try { health = await request("/api/health"); if (health.status === 200) break; } catch { /* not listening yet */ }
  await new Promise((resolve) => setTimeout(resolve, 3000));
}
if (!check("health endpoint is up", health?.status === 200, `status ${health?.status ?? "no response"}`)) process.exit(1);
if (args.commit) check("health reports the build commit", health.body.commit === args.commit, health.body.commit);
check("background worker is running", health.body.worker?.running === true);

// 2. Sign in (first run: forced password change).
let session;
if (args["first-run"]) {
  const login = await request("/api/auth", { method: "POST", body: JSON.stringify({ email: OWNER, password: "changeme" }) });
  check("seeded owner must change password", login.status === 200 && login.body.mustChangePassword === true, JSON.stringify(login.body));
  const change = cookieFrom(login.response, "vynmesh_password_change");
  const changed = await request("/api/auth/change-password", { method: "POST", headers: { Cookie: change ?? "" }, body: JSON.stringify({ password: args.password }) });
  check("password change succeeds", changed.status === 200, JSON.stringify(changed.body));
  session = cookieFrom(changed.response, "vynmesh_session");
  const reused = await request("/api/auth", { method: "POST", body: JSON.stringify({ email: OWNER, password: "changeme" }) });
  check("default password no longer works", reused.status === 401);
} else {
  const login = await request("/api/auth", { method: "POST", body: JSON.stringify({ email: OWNER, password: args.password }) });
  check("owner signs in with the changed password (data persisted)", login.status === 200 && login.body.mustChangePassword === false, JSON.stringify(login.body));
  session = cookieFrom(login.response, "vynmesh_session");
}
if (!check("session cookie issued", Boolean(session))) process.exit(1);
const asUser = { headers: { Cookie: session } };

const me = await request("/api/auth/me", asUser);
check("session is valid", me.status === 200 && me.body.role === "owner", JSON.stringify(me.body).slice(0, 200));

// 3. Dashboard: seeds and ingests the demo sources on first use (native SQLite, parsers, index, lake).
const mesh = await request("/api/mesh", asUser);
check("dashboard loads with demo sources", mesh.status === 200 && Array.isArray(mesh.body.sources) && mesh.body.sources.length >= 3, `status ${mesh.status}, sources ${mesh.body.sources?.length}`);

// 4. API token, REST v1 and MCP.
const created = await request("/api/settings/tokens", { method: "POST", ...asUser, body: JSON.stringify({ name: "smoke-test", expiresInDays: 1 }) });
const token = created.body.token;
check("API token created", created.status === 200 && typeof token === "string" && token.startsWith("vm_"));
const bearer = { headers: { Authorization: `Bearer ${token}` } };
check("REST rejects missing token", (await request("/api/v1/sources")).status === 401);
const sources = await request("/api/v1/sources", bearer);
check("REST lists sources", sources.status === 200 && sources.body.sources?.length >= 3);
const search = await request(`/api/v1/search?q=${encodeURIComponent("payment review")}`, bearer);
check("REST search finds ingested content", search.status === 200 && search.body.results?.length > 0, `results ${search.body.results?.length}`);
const mcp = await request("/api/mcp", { method: "POST", ...bearer, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
check("MCP lists tools", mcp.status === 200 && mcp.body.result?.tools?.some((tool) => tool.name === "search"));
const tokenId = created.body.tokens?.find((item) => item.name === "smoke-test" && !item.revoked)?.id;
const revoked = await request("/api/settings/tokens", { method: "POST", ...asUser, body: JSON.stringify({ action: "revoke", tokenId }) });
check("API token revoked", revoked.status === 200 && (await request("/api/v1/sources", bearer)).status === 401);

// 5. Security headers.
const page = await fetch(`${base}/`, { redirect: "manual" });
check("security headers present", Boolean(page.headers.get("x-content-type-options")), `x-content-type-options=${page.headers.get("x-content-type-options")}`);

console.log(failures === 0 ? "\nSmoke test passed." : `\nSmoke test failed: ${failures} check(s).`);
process.exit(failures === 0 ? 0 : 1);
