import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { readMicrosoftSource } from "../../src/lib/connector-adapters.ts";
import { liveEnv } from "./live-env.ts";

const { skip, env } = liveEnv("microsoft", ["VYNMESH_LIVE_MS_TENANT_ID", "VYNMESH_LIVE_MS_CLIENT_ID", "VYNMESH_LIVE_MS_CLIENT_SECRET", "VYNMESH_LIVE_MS_SITE"], ["VYNMESH_LIVE_MS_FOLDER_ID", "VYNMESH_LIVE_MS_ONEDRIVE_DRIVE_ID"]);

/**
 * Needs an Entra app with Graph application permissions Sites.Read.All and Files.Read.All (admin consented) and a
 * SharePoint site whose library holds at least one supported file (.txt, .md, .pdf, .docx, .csv, .json, ...).
 * VYNMESH_LIVE_MS_SITE is the site id: "contoso.sharepoint.com,<site-guid>,<web-guid>" (see docs/TESTING.md to look it up).
 */
describe("SharePoint and OneDrive connectors (live)", { skip }, () => {
  const credentials = { tenantId: env.VYNMESH_LIVE_MS_TENANT_ID, clientId: env.VYNMESH_LIVE_MS_CLIENT_ID, clientSecret: env.VYNMESH_LIVE_MS_CLIENT_SECRET };
  const site = { ...credentials, endpoint: env.VYNMESH_LIVE_MS_SITE, folderId: env.VYNMESH_LIVE_MS_FOLDER_ID || undefined };

  it("reads documents from the SharePoint site library", async () => {
    const records = await readMicrosoftSource(site, "sharepoint");
    assert.ok(records.length > 0, "the site library must contain at least one supported file");
    assert.ok(records.every((record) => record.content.length > 0 && record.sourceLocator.length > 0));
  });

  it("copies item permissions when syncPermissions is on", async () => {
    const records = await readMicrosoftSource({ ...site, syncPermissions: "true" }, "sharepoint");
    assert.ok(records.length > 0);
    for (const record of records) {
      assert.ok(Array.isArray(record.allowedPrincipals), `${record.sourceLocator} has no permission list`);
      assert.ok(record.allowedPrincipals!.every((principal) => typeof principal === "string" && principal.length > 0));
    }
  });

  it("reads a OneDrive drive", { skip: env.VYNMESH_LIVE_MS_ONEDRIVE_DRIVE_ID ? false : "set VYNMESH_LIVE_MS_ONEDRIVE_DRIVE_ID to test OneDrive" }, async () => {
    const records = await readMicrosoftSource({ ...credentials, driveId: env.VYNMESH_LIVE_MS_ONEDRIVE_DRIVE_ID }, "onedrive");
    assert.ok(records.length > 0, "the drive must contain at least one supported file");
  });
});
