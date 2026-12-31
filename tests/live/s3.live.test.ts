import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { CreateBucketCommand, DeleteObjectsCommand, HeadBucketCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { readS3Source } from "../../src/lib/connector-adapters.ts";
import { S3LakeStorage } from "../../src/lib/lake-storage.ts";
import { liveEnv, runId } from "./live-env.ts";

const { skip, env } = liveEnv("s3", ["VYNMESH_LIVE_S3_ACCESS_KEY", "VYNMESH_LIVE_S3_SECRET_KEY", "VYNMESH_LIVE_S3_BUCKET"], ["VYNMESH_LIVE_S3_ENDPOINT", "VYNMESH_LIVE_S3_REGION"]);

describe("S3 connector and lake (live)", { skip }, () => {
  const endpoint = env.VYNMESH_LIVE_S3_ENDPOINT || undefined;
  const region = env.VYNMESH_LIVE_S3_REGION || "us-east-1";
  const bucket = env.VYNMESH_LIVE_S3_BUCKET;
  const client = new S3Client({ region, endpoint, forcePathStyle: Boolean(endpoint), credentials: { accessKeyId: env.VYNMESH_LIVE_S3_ACCESS_KEY, secretAccessKey: env.VYNMESH_LIVE_S3_SECRET_KEY } });
  const prefix = `${runId}/`;
  const docs = `${prefix}docs/`;
  const find = (records: Array<{ sourceLocator: string }>, file: string) => records.filter((record) => record.sourceLocator.startsWith(`${docs}${file}`));

  async function removeRunObjects() {
    let token: string | undefined;
    do {
      const listed = await client.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, ContinuationToken: token }));
      const keys = (listed.Contents ?? []).flatMap((item) => item.Key ? [{ Key: item.Key }] : []);
      if (keys.length) await client.send(new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: keys, Quiet: true } }));
      token = listed.IsTruncated ? listed.NextContinuationToken : undefined;
    } while (token);
  }

  before(async () => {
    // Buckets are only created on a self-hosted endpoint (MinIO); on AWS the bucket must already exist.
    if (endpoint) await client.send(new HeadBucketCommand({ Bucket: bucket })).catch(() => client.send(new CreateBucketCommand({ Bucket: bucket })));
    const put = (key: string, body: string, tagging?: string) => client.send(new PutObjectCommand({ Bucket: bucket, Key: `${prefix}${key}`, Body: body, Tagging: tagging }));
    // S3 tag values cannot contain commas, so principals are space-separated.
    await put("docs/policy.txt", "Payment reviews above 10k need two approvers.", "vm-acl=alice%40example.com%20bob%40example.com");
    await put("docs/rates.json", JSON.stringify([{ id: "r1", currency: "EUR", rate: 1.1 }, { id: "r2", currency: "GBP", rate: 1.3 }]));
    await put("docs/image.bin", "not a supported document");
    await put("other/outside.txt", "This file is outside the configured prefix.");
  });
  after(async () => {
    await removeRunObjects().catch(() => undefined);
  });

  const config = () => ({ bucket, prefix: docs, endpoint, region, accessKeyId: env.VYNMESH_LIVE_S3_ACCESS_KEY, secretAccessKey: env.VYNMESH_LIVE_S3_SECRET_KEY });

  it("reads supported objects under the prefix only", async () => {
    const records = await readS3Source(config(), client);
    const locators = records.map((record) => record.sourceLocator);
    assert.equal(find(records, "policy.txt").length, 1, locators.join(", "));
    assert.equal(find(records, "rates.json").length, 2, locators.join(", "));
    assert.ok(!locators.some((locator) => locator.includes("image.bin") || locator.includes("outside")));
    assert.match((find(records, "policy.txt")[0] as { content: string }).content, /two approvers/);
  });

  it("builds its own client from connector config, as the app does", async () => {
    const records = await readS3Source(config());
    assert.equal(records.length, 3);
  });

  it("copies object-tag permissions onto records", async () => {
    const records = await readS3Source({ ...config(), aclTagKey: "vm-acl" }, client);
    assert.deepEqual(find(records, "policy.txt").map((record) => record.allowedPrincipals), [["alice@example.com", "bob@example.com"]]);
    assert.ok(find(records, "rates.json").every((record) => record.allowedPrincipals === undefined), "objects without the tag keep source-level access");
  });

  it("stores, counts, and removes lake objects", async () => {
    const previous = process.env.VYNMESH_LAKE_S3_SSE;
    if (endpoint) process.env.VYNMESH_LAKE_S3_SSE = "none";
    try {
      const lake = new S3LakeStorage(bucket, `${prefix}lake/`, client);
      const locator = lake.put("raw/src-1/snapshot.json", JSON.stringify({ ok: true }));
      lake.put("curated/src-1/a.json", "{}");
      lake.put("curated/src-1/b.json", "{}");
      assert.equal(locator, `s3://${bucket}/${prefix}lake/raw/src-1/snapshot.json`);
      await lake.flush();
      await lake.refreshStats();
      assert.deepEqual([lake.stats().rawObjects, lake.stats().curatedObjects], [1, 2]);
      await lake.deletePrefix(`${prefix}lake/curated/src-1`);
      await lake.refreshStats();
      assert.equal(lake.stats().curatedObjects, 0);
    } finally {
      if (previous === undefined) delete process.env.VYNMESH_LAKE_S3_SSE; else process.env.VYNMESH_LAKE_S3_SSE = previous;
    }
  });
});
