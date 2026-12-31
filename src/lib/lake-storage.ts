import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DeleteObjectsCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";

export type LakeStats = { rawObjects: number; curatedObjects: number; bytes: number };

/**
 * Storage boundary for the data lake (raw source snapshots + curated records).
 * Keys are forward-slash paths such as `raw/<sourceId>/<timestamp>.json`; `put` returns the locator stored in the catalog.
 * `put` is synchronous because curated objects are written inside the catalog transaction; object-store drivers start the
 * upload immediately and `flush` waits for (and surfaces failures of) every upload still in flight.
 */
export interface LakeStorage {
  readonly driver: string;
  put(key: string, body: string): string;
  removePrefix(prefix: string): void;
  stats(): LakeStats;
  flush(): Promise<void>;
}

export function assertLakeKey(key: string) {
  if (!/^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/.test(key) || key.split("/").some((part) => part === "." || part === "..")) throw new Error(`Invalid lake key: ${key}`);
  return key;
}

export class LocalLakeStorage implements LakeStorage {
  readonly driver = "local";
  readonly root: string;
  constructor(root: string) { this.root = root; }

  private resolve(key: string) { return path.join(this.root, ...assertLakeKey(key).split("/")); }

  put(key: string, body: string) {
    const file = this.resolve(key);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, body);
    return file;
  }

  removePrefix(prefix: string) { rmSync(this.resolve(prefix), { recursive: true, force: true }); }

  async flush() { /* local writes are already durable */ }

  stats(): LakeStats {
    const raw = countFiles(path.join(this.root, "raw"));
    const curated = countFiles(path.join(this.root, "curated"));
    return { rawObjects: raw.count, curatedObjects: curated.count, bytes: raw.bytes + curated.bytes };
  }
}

function countFiles(root: string): { count: number; bytes: number } {
  let count = 0;
  let bytes = 0;
  let entries: string[];
  try { entries = readdirSync(root); } catch { return { count: 0, bytes: 0 }; }
  for (const entry of entries) {
    const full = path.join(root, entry);
    const info = statSync(full);
    if (info.isDirectory()) { const nested = countFiles(full); count += nested.count; bytes += nested.bytes; }
    else { count += 1; bytes += info.size; }
  }
  return { count, bytes };
}

type S3Sender = { send(command: unknown): Promise<unknown> };
const STATS_TTL_MS = 5 * 60_000;

/** S3 (or S3-compatible: MinIO, R2, Ceph) lake. Locators are `s3://bucket/key`; stats are refreshed in the background. */
export class S3LakeStorage implements LakeStorage {
  readonly driver = "s3";
  private readonly pending = new Set<Promise<void>>();
  private readonly failures: string[] = [];
  private cached: LakeStats = { rawObjects: 0, curatedObjects: 0, bytes: 0 };
  private statsAt = 0;
  private refreshing: Promise<void> | undefined;

  readonly bucket: string;
  readonly prefix: string;
  private readonly client: S3Sender;

  constructor(bucket: string, prefix: string, client: S3Sender) { this.bucket = bucket; this.prefix = prefix; this.client = client; }

  private objectKey(key: string) { return `${this.prefix}${assertLakeKey(key)}`; }

  put(key: string, body: string) {
    const objectKey = this.objectKey(key);
    const upload: Promise<void> = this.client.send(new PutObjectCommand({ Bucket: this.bucket, Key: objectKey, Body: body, ContentType: "application/json", ServerSideEncryption: process.env.VYNMESH_LAKE_S3_SSE === "none" ? undefined : "AES256" }))
      .then(() => undefined, (error: unknown) => { this.failures.push(`${objectKey}: ${error instanceof Error ? error.message : "upload failed"}`); })
      .finally(() => { this.pending.delete(upload); });
    this.pending.add(upload);
    return `s3://${this.bucket}/${objectKey}`;
  }

  async flush() {
    while (this.pending.size > 0) await Promise.all([...this.pending]);
    if (this.failures.length === 0) return;
    const failed = this.failures.splice(0);
    throw new Error(`${failed.length} lake upload(s) failed, e.g. ${failed[0]}`);
  }

  removePrefix(prefix: string) {
    void this.deletePrefix(this.objectKey(prefix)).catch((error: unknown) => console.warn(`[lake] could not remove ${prefix}: ${error instanceof Error ? error.message : error}`));
  }

  async deletePrefix(objectPrefix: string) {
    let token: string | undefined;
    do {
      const listed = await this.client.send(new ListObjectsV2Command({ Bucket: this.bucket, Prefix: `${objectPrefix}/`, ContinuationToken: token })) as { Contents?: Array<{ Key?: string }>; IsTruncated?: boolean; NextContinuationToken?: string };
      const keys = (listed.Contents ?? []).flatMap((item) => item.Key ? [{ Key: item.Key }] : []);
      if (keys.length) await this.client.send(new DeleteObjectsCommand({ Bucket: this.bucket, Delete: { Objects: keys, Quiet: true } }));
      token = listed.IsTruncated ? listed.NextContinuationToken : undefined;
    } while (token);
  }

  stats(): LakeStats {
    if (Date.now() - this.statsAt > STATS_TTL_MS && !this.refreshing) {
      this.refreshing = this.refreshStats().catch(() => undefined).finally(() => { this.refreshing = undefined; });
    }
    return this.cached;
  }

  async refreshStats() {
    const next: LakeStats = { rawObjects: 0, curatedObjects: 0, bytes: 0 };
    for (const area of ["raw", "curated"] as const) {
      let token: string | undefined;
      do {
        const listed = await this.client.send(new ListObjectsV2Command({ Bucket: this.bucket, Prefix: `${this.prefix}${area}/`, ContinuationToken: token })) as { Contents?: Array<{ Size?: number }>; IsTruncated?: boolean; NextContinuationToken?: string };
        for (const item of listed.Contents ?? []) { if (area === "raw") next.rawObjects++; else next.curatedObjects++; next.bytes += item.Size ?? 0; }
        token = listed.IsTruncated ? listed.NextContinuationToken : undefined;
      } while (token);
    }
    this.cached = next;
    this.statsAt = Date.now();
  }
}

export function normalizeLakePrefix(value: string | undefined) {
  const trimmed = (value ?? "").replace(/^\/+|\/+$/g, "");
  return trimmed ? `${assertLakeKey(trimmed)}/` : "";
}

let lake: LakeStorage | undefined;

/** `VYNMESH_LAKE_DRIVER` selects the backend: `local` (default, files under the data directory) or `s3`. */
export function getLakeStorage(dataRoot: string): LakeStorage {
  if (lake) return lake;
  const driver = (process.env.VYNMESH_LAKE_DRIVER ?? "local").toLowerCase();
  if (driver === "s3") {
    const bucket = process.env.VYNMESH_LAKE_S3_BUCKET;
    if (!bucket) throw new Error("VYNMESH_LAKE_DRIVER=s3 requires VYNMESH_LAKE_S3_BUCKET.");
    const endpoint = process.env.VYNMESH_LAKE_S3_ENDPOINT || undefined;
    const client = new S3Client({ region: process.env.VYNMESH_LAKE_S3_REGION || process.env.AWS_REGION || "us-east-1", endpoint, forcePathStyle: Boolean(endpoint) });
    lake = new S3LakeStorage(bucket, normalizeLakePrefix(process.env.VYNMESH_LAKE_S3_PREFIX), client);
    return lake;
  }
  if (driver !== "local") throw new Error(`Unknown lake driver "${driver}". Use VYNMESH_LAKE_DRIVER=local or s3.`);
  lake = new LocalLakeStorage(process.env.VYNMESH_LAKE_ROOT || path.join(dataRoot, "lake"));
  return lake;
}
